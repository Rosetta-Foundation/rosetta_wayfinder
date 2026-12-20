export const ROOM_TOKENS = {
  Config: Symbol.for('RoomConfig'),
  Storage: Symbol.for('RoomStorage'),
  Runtime: Symbol.for('RoomRuntime'),
  Inference: Symbol.for('RoomInference'),
  Pages: Symbol.for('RoomPages'),
  Documents: Symbol.for('RoomDocuments'),
  DocumentReader: Symbol.for('RoomDocumentReader'),
  Images: Symbol.for('RoomImages'),
  ImageService: Symbol.for('RoomImageService'),
  Service: Symbol.for('RoomService'),
  Handler: Symbol.for('RoomHandler'),
} as const;
