/// Reads one PDF or one image from stdin and writes a single JSON object.
///
/// Invocation is `read-document pdf` or `read-document image`. Bytes come
/// only from stdin. The process does not open files, the network, URLs, or
/// document actions, and it never prints document contents on stderr.
///
/// PDF pages use PDFKit's own string. Vision runs only when that string has
/// no readable characters, and for PNG, JPEG, WebP, or TIFF input. A document
/// with no readable characters is `empty`, not a successful reading.
///
/// Limits: 12 MiB input, 80 PDF pages, 20 OCR pages, 1800 px render edge,
/// 256 KiB of UTF-8 in `text`. Classified results exit 0.
import AppKit
import Foundation
import ImageIO
import PDFKit
import Vision

private let maxInputBytes = 12 * 1024 * 1024
private let maxTextBytes = 256 * 1024
private let maxPages = 80
private let maxOcrPages = 20
private let maxRenderEdge = 1800
private let maxImageEdge = 1_000_000
private let maxNativeCharacters = 300_000

private enum Mode {
  case pdf
  case image
}

private struct Failure: Encodable {
  let error: String
}

private struct Success: Encodable {
  let text: String
  let truncated: Bool
  let pageCount: Int
  let ocrPages: [Int]
}

private enum OcrOutcome {
  case text(String)
  case blank
  case failed
}

private final class Transcript {
  private(set) var text = ""
  private(set) var bytes = 0
  private(set) var hitLimit = false
  private(set) var extracted = false
  private(set) var lastWroteBody = false
  var ocrPages: [Int] = []
  var renderFailed = false
  var stoppedEarly = false

  /// Returns false when the byte cap was hit and the caller should stop.
  /// `lastWroteBody` is true only when non-blank body bytes were stored.
  @discardableResult
  func append(header: String, body: String, counts: Bool) -> Bool {
    lastWroteBody = false
    let separator = text.isEmpty ? "" : "\n"
    let separatorBytes = separator.utf8.count
    let room = maxTextBytes - bytes - separatorBytes
    if room <= 0 {
      hitLimit = true
      return false
    }
    let block = header + body
    if block.utf8.count <= room {
      text += separator + block
      bytes += separatorBytes + block.utf8.count
      if counts && isBlank(body) == false {
        extracted = true
        lastWroteBody = true
      }
      return true
    }
    hitLimit = true
    let prefix = utf8Prefix(block, maxBytes: room)
    if prefix.isEmpty {
      return false
    }
    text += separator + prefix
    bytes += separatorBytes + prefix.utf8.count
    if counts && prefix.hasPrefix(header) {
      let rest = String(prefix.dropFirst(header.count))
      if isBlank(rest) == false {
        extracted = true
        lastWroteBody = true
      }
    }
    return false
  }
}

@main
struct ReadDocument {
  static func main() {
    do {
      try run()
    } catch {
      emit(Failure(error: "unreadable"))
    }
  }
}

private func run() throws {
  guard CommandLine.arguments.count == 2 else {
    emit(Failure(error: "unreadable"))
  }
  let mode: Mode
  switch CommandLine.arguments[1] {
  case "pdf":
    mode = .pdf
  case "image":
    mode = .image
  default:
    emit(Failure(error: "unreadable"))
  }
  if isatty(STDIN_FILENO) != 0 {
    emit(Failure(error: "unreadable"))
  }
  switch try readInput() {
  case .tooLarge:
    emit(Failure(error: "too-large"))
  case .bytes(let data):
    if data.isEmpty {
      emit(Failure(error: "unreadable"))
    }
    switch mode {
    case .pdf:
      readPdf(data)
    case .image:
      try readImage(data)
    }
  }
}

private enum Input {
  case bytes(Data)
  case tooLarge
}

private func readInput() throws -> Input {
  let handle = FileHandle.standardInput
  var data = Data()
  data.reserveCapacity(min(maxInputBytes, 1_048_576))
  while data.count < maxInputBytes {
    let want = min(65_536, maxInputBytes - data.count)
    guard let chunk = try handle.read(upToCount: want), chunk.isEmpty == false else {
      return .bytes(data)
    }
    data.append(chunk)
  }
  if let extra = try handle.read(upToCount: 1), extra.isEmpty == false {
    return .tooLarge
  }
  return .bytes(data)
}

private func readPdf(_ data: Data) {
  guard hasPdfMagic(data), let document = PDFDocument(data: data) else {
    emit(Failure(error: "unreadable"))
  }
  if document.isLocked {
    emit(Failure(error: "locked"))
  }
  let count = document.pageCount
  if count <= 0 {
    emit(Failure(error: "empty"))
  }
  let transcript = Transcript()
  if count > maxPages {
    transcript.stoppedEarly = true
  }
  let visit = min(count, maxPages)
  var ocrRuns = 0
  for index in 0..<visit {
    if transcript.hitLimit {
      break
    }
    let pageNumber = index + 1
    guard let page = document.page(at: index) else {
      transcript.renderFailed = true
      if transcript.append(
        header: pageHeader(pageNumber),
        body: "[Skipped: this page could not be read.]",
        counts: false
      ) == false {
        break
      }
      continue
    }
    let native = pdfText(page)
    if page.numberOfCharacters > maxNativeCharacters {
      transcript.stoppedEarly = true
      if isBlank(native) {
        if transcript.append(
          header: pageHeader(pageNumber),
          body: "[Skipped: this page was too long to read.]",
          counts: false
        ) == false {
          break
        }
        continue
      }
    }
    if isBlank(native) == false {
      if transcript.append(header: pageHeader(pageNumber), body: native, counts: true) == false {
        break
      }
      continue
    }
    if ocrRuns >= maxOcrPages {
      transcript.stoppedEarly = true
      if transcript.append(
        header: pageHeader(pageNumber),
        body: "[Skipped: text recognition limit reached.]",
        counts: false
      ) == false {
        break
      }
      continue
    }
    ocrRuns += 1
    switch ocrPage(page) {
    case .text(let recognized):
      let keepGoing = transcript.append(
        header: pageHeader(pageNumber) + "[OCR]\n",
        body: recognized,
        counts: true
      )
      if transcript.lastWroteBody {
        transcript.ocrPages.append(pageNumber)
      }
      if keepGoing == false {
        break
      }
    case .blank:
      if transcript.append(
        header: pageHeader(pageNumber),
        body: "[Skipped: no readable text.]",
        counts: false
      ) == false {
        break
      }
    case .failed:
      transcript.renderFailed = true
      if transcript.append(
        header: pageHeader(pageNumber),
        body: "[Skipped: this page could not be read.]",
        counts: false
      ) == false {
        break
      }
    }
  }
  if count > maxPages && transcript.hitLimit == false {
    transcript.append(
      header: "",
      body: "[Truncated: stopped after 80 pages.]",
      counts: false
    )
  }
  finish(count: count, transcript: transcript)
}

private func readImage(_ data: Data) throws {
  guard let kind = imageKind(data) else {
    emit(Failure(error: "unreadable"))
  }
  let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
  guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else {
    emit(Failure(error: "unreadable"))
  }
  guard let uti = CGImageSourceGetType(source) as String?, kind.matches(uti) else {
    emit(Failure(error: "unreadable"))
  }
  let count = CGImageSourceGetCount(source)
  if count <= 0 {
    emit(Failure(error: "unreadable"))
  }
  let transcript = Transcript()
  if count > maxPages {
    transcript.stoppedEarly = true
  }
  let visit = min(count, maxPages)
  var ocrRuns = 0
  for index in 0..<visit {
    if transcript.hitLimit {
      break
    }
    let pageNumber = index + 1
    if ocrRuns >= maxOcrPages {
      transcript.stoppedEarly = true
      if transcript.append(
        header: pageHeader(pageNumber),
        body: "[Skipped: text recognition limit reached.]",
        counts: false
      ) == false {
        break
      }
      continue
    }
    ocrRuns += 1
    switch ocrImage(source, index: index) {
    case .text(let recognized):
      let keepGoing = transcript.append(
        header: pageHeader(pageNumber) + "[OCR]\n",
        body: recognized,
        counts: true
      )
      if transcript.lastWroteBody {
        transcript.ocrPages.append(pageNumber)
      }
      if keepGoing == false {
        break
      }
    case .blank:
      if transcript.append(
        header: pageHeader(pageNumber),
        body: "[Skipped: no readable text.]",
        counts: false
      ) == false {
        break
      }
    case .failed:
      transcript.renderFailed = true
      if transcript.append(
        header: pageHeader(pageNumber),
        body: "[Skipped: this page could not be read.]",
        counts: false
      ) == false {
        break
      }
    }
  }
  if count > maxPages && transcript.hitLimit == false {
    transcript.append(
      header: "",
      body: "[Truncated: stopped after 80 pages.]",
      counts: false
    )
  }
  finish(count: count, transcript: transcript)
}

private func finish(count: Int, transcript: Transcript) -> Never {
  let truncated =
    transcript.hitLimit || transcript.stoppedEarly || transcript.renderFailed
  if transcript.extracted
    || (transcript.stoppedEarly && transcript.text.isEmpty == false)
  {
    emit(
      Success(
        text: transcript.text,
        truncated: truncated,
        pageCount: count,
        ocrPages: transcript.ocrPages
      )
    )
  }
  if transcript.renderFailed {
    emit(Failure(error: "unreadable"))
  }
  emit(Failure(error: "empty"))
}

private func pageHeader(_ page: Int) -> String {
  "[Page \(page)]\n"
}

private func pdfText(_ page: PDFPage) -> String {
  let count = page.numberOfCharacters
  if count > maxNativeCharacters {
    let range = NSRange(location: 0, length: maxNativeCharacters)
    return page.selection(for: range)?.string ?? ""
  }
  return page.string ?? ""
}

private func ocrPage(_ page: PDFPage) -> OcrOutcome {
  guard let rendered = thumbnail(of: page) else {
    return .failed
  }
  return recognize(rendered)
}

private func thumbnail(of page: PDFPage) -> CGImage? {
  let boxes: [PDFDisplayBox] = [.cropBox, .mediaBox]
  for box in boxes {
    guard let size = renderSize(page.bounds(for: box)) else {
      continue
    }
    let image = page.thumbnail(of: size, for: box)
    if let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) {
      return prepared(cg)
    }
    var rect = CGRect(origin: .zero, size: image.size)
    if let cg = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) {
      return prepared(cg)
    }
  }
  return nil
}

private func renderSize(_ bounds: CGRect) -> CGSize? {
  let width = bounds.width
  let height = bounds.height
  guard width.isFinite, height.isFinite, width > 0, height > 0 else {
    return nil
  }
  let edge = max(width, height)
  guard edge.isFinite, edge > 0 else {
    return nil
  }
  let scale = Double(maxRenderEdge) / Double(edge)
  guard scale.isFinite, scale > 0 else {
    return nil
  }
  var fittedWidth = (Double(width) * scale).rounded(.down)
  var fittedHeight = (Double(height) * scale).rounded(.down)
  if fittedWidth < 1 { fittedWidth = 1 }
  if fittedHeight < 1 { fittedHeight = 1 }
  if fittedWidth > Double(maxRenderEdge) { fittedWidth = Double(maxRenderEdge) }
  if fittedHeight > Double(maxRenderEdge) { fittedHeight = Double(maxRenderEdge) }
  return CGSize(width: fittedWidth, height: fittedHeight)
}

private func ocrImage(_ source: CGImageSource, index: Int) -> OcrOutcome {
  guard CGImageSourceGetStatusAtIndex(source, index) == .statusComplete else {
    return .failed
  }
  guard let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) else {
    return .failed
  }
  let props = properties as NSDictionary
  guard
    let width = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
    let height = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
    width >= 1,
    height >= 1,
    width <= maxImageEdge,
    height <= maxImageEdge
  else {
    return .failed
  }
  let options =
    [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxRenderEdge,
      kCGImageSourceShouldCacheImmediately: true,
    ] as CFDictionary
  guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, index, options) else {
    return .failed
  }
  guard let bounded = prepared(thumbnail) else {
    return .failed
  }
  return recognize(bounded)
}

private func prepared(_ image: CGImage) -> CGImage? {
  let width = image.width
  let height = image.height
  guard width > 0, height > 0 else {
    return nil
  }
  guard width <= maxRenderEdge * 4, height <= maxRenderEdge * 4 else {
    return nil
  }
  let scale = min(1, Double(maxRenderEdge) / Double(max(width, height)))
  let fittedWidth = max(1, Int((Double(width) * scale).rounded(.down)))
  let fittedHeight = max(1, Int((Double(height) * scale).rounded(.down)))
  guard fittedWidth <= maxRenderEdge, fittedHeight <= maxRenderEdge else {
    return nil
  }
  guard
    let context = CGContext(
      data: nil,
      width: fittedWidth,
      height: fittedHeight,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )
  else {
    return nil
  }
  context.interpolationQuality = .high
  context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
  context.fill(CGRect(x: 0, y: 0, width: fittedWidth, height: fittedHeight))
  context.draw(
    image,
    in: CGRect(x: 0, y: 0, width: fittedWidth, height: fittedHeight)
  )
  return context.makeImage()
}

private func recognize(_ image: CGImage) -> OcrOutcome {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = false
  request.automaticallyDetectsLanguage = true
  request.revision = VNRecognizeTextRequestRevision3
  let handler = VNImageRequestHandler(cgImage: image, orientation: .up, options: [:])
  do {
    try handler.perform([request])
  } catch {
    return .failed
  }
  let observations = request.results ?? []
  let sorted = observations.sorted { left, right in
    let deltaY = left.boundingBox.midY - right.boundingBox.midY
    if abs(deltaY) > 0.015 {
      return deltaY > 0
    }
    return left.boundingBox.minX < right.boundingBox.minX
  }
  let lines = sorted.compactMap { $0.topCandidates(1).first?.string }
  let text = lines.joined(separator: "\n")
  if isBlank(text) {
    return .blank
  }
  return .text(text)
}

private enum ImageKind {
  case png
  case jpeg
  case webp
  case tiff

  func matches(_ uti: String) -> Bool {
    switch self {
    case .png:
      return uti == "public.png"
    case .jpeg:
      return uti == "public.jpeg"
    case .webp:
      return uti == "public.webp" || uti == "org.webmproject.webp"
    case .tiff:
      return uti == "public.tiff"
    }
  }
}

private func imageKind(_ data: Data) -> ImageKind? {
  if data.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
    return .png
  }
  if data.count >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
    return .jpeg
  }
  if data.count >= 12,
    data.starts(with: Data("RIFF".utf8)),
    data.subdata(in: 8..<12) == Data("WEBP".utf8)
  {
    return .webp
  }
  if data.count >= 4 {
    let little =
      data[0] == 0x49 && data[1] == 0x49 && data[2] == 0x2A && data[3] == 0x00
    let big =
      data[0] == 0x4D && data[1] == 0x4D && data[2] == 0x00 && data[3] == 0x2A
    if little || big {
      return .tiff
    }
  }
  return nil
}

private func hasPdfMagic(_ data: Data) -> Bool {
  var index = 0
  if data.count >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF {
    index = 3
  }
  while index < data.count && index < 1024 {
    let byte = data[index]
    if byte == 0x09 || byte == 0x0A || byte == 0x0D || byte == 0x20 {
      index += 1
      continue
    }
    break
  }
  let magic = Data("%PDF".utf8)
  guard index + magic.count <= data.count else {
    return false
  }
  return data.subdata(in: index..<(index + magic.count)) == magic
}

private func isBlank(_ text: String) -> Bool {
  text.unicodeScalars.allSatisfy { CharacterSet.whitespacesAndNewlines.contains($0) }
}

private func utf8Prefix(_ text: String, maxBytes: Int) -> String {
  if maxBytes <= 0 {
    return ""
  }
  var used = 0
  var end = text.startIndex
  var index = text.startIndex
  while index < text.endIndex {
    let next = text.index(after: index)
    let size = text[index..<next].utf8.count
    if used + size > maxBytes {
      break
    }
    used += size
    end = next
    index = next
  }
  return String(text[..<end])
}

private func emit(_ value: some Encodable) -> Never {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
  let payload = (try? encoder.encode(value)) ?? Data("{\"error\":\"unreadable\"}".utf8)
  var output = payload
  output.append(0x0A)
  try? FileHandle.standardOutput.write(contentsOf: output)
  exit(0)
}
