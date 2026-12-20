export interface RoomConfig {
  ollamaUrl: string;
}

export interface ServerConfig extends RoomConfig {
  port: number;
  home: string;
  path: string;
  storage: string;
  assets: string;
  profilePath: string;
}

export interface LocalModel {
  name: string;
  digest: string;
}

export interface InferenceInput {
  model: string;
  digest: string;
  thinking: 'low' | 'off';
  /** Approved results of a model-initiated request, for native tool replay. */
  toolPages?: PageExcerpt[];
  messages: {
    role: 'system' | 'assistant' | 'user';
    content: string;
    images?: string[];
  }[];
}

export interface InferenceStats {
  input: number;
  output: number;
  seconds: number;
  tokensPerSecond: number;
  memoryBytes?: number;
}

export interface RoomSummary {
  id: string;
  title: string;
  updatedAt: string;
}

/** A bounded, static source excerpt, not text authored by the user. */
export interface PageExcerpt {
  url: string;
  text: string;
  truncated: boolean;
  fetchedAt: string;
  /** How `text` was produced. Absent on excerpts saved before this field. */
  format?: 'html' | 'text' | 'pdf' | 'image';
  /** 1-based page count reported by the document reader. */
  pageCount?: number;
  /** 1-based pages whose text came from OCR. */
  ocrPages?: number[];
}

export interface Turn {
  message: string;
  screenshotSha256?: string;
  screenshotHashes?: string[];
  /** Only the URLs actually requested by the model and approved for this turn. */
  requestedLinks?: string[];
  pages?: PageExcerpt[];
  answer: string;
  model: string;
  profile: boolean;
  thinking: 'off' | 'low';
  status: 'complete' | 'stopped' | 'failed';
  createdAt: string;
  provenance?: {
    modelDigest: string;
    profileSha256: string | null;
    messagesSha256: string;
    history: number[];
  };
  stats?: InferenceStats & { omitted: number };
}

export interface Room extends RoomSummary {
  context: string;
  turns: Turn[];
}

export interface RoomState {
  models: string[];
  profileAvailable: boolean;
  rooms: RoomSummary[];
}

export interface TurnRequest {
  id?: string;
  context?: string;
  message: string;
  /** Legacy single-image clients. Mutually exclusive with screenshots. */
  screenshot?: string;
  /** Ordered transient JPEGs, never stored or replayed. */
  screenshots?: string[];
  /** Explicitly approved URLs from user messages only. */
  links?: string[];
  /** Reply to a pending suggestion. No network operation is implied by this flag. */
  linkDecision?: 'approve' | 'manual' | 'skip';
  model: string;
  profile: boolean;
  thinking: 'off' | 'low';
}

export type RoomEvent =
  | { type: 'link-request'; links: string[]; byModel: boolean }
  | { type: 'reading'; url: string }
  | { type: 'start'; id: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; room: Room }
  | { type: 'error'; message: string };
