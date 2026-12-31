// Subset of the public interface v0 (see the "インターフェース v0" tab of the spec).

export type ISODate = string;
export type ISODateTime = string;

export type Classification = 'public' | 'internal' | 'confidential' | 'restricted';
export const CLASSIFICATION_ORDER: Classification[] = ['public', 'internal', 'confidential', 'restricted'];

export function withinCeiling(c: Classification, ceiling: Classification): boolean {
  return CLASSIFICATION_ORDER.indexOf(c) <= CLASSIFICATION_ORDER.indexOf(ceiling);
}

export type SubjectRef =
  | { type: 'user'; id: string }
  | { type: 'group'; id: string }
  | { type: 'service'; id: string };

export type ResourceRef =
  | { type: 'workspace'; id: string }
  | { type: 'project'; id: string }
  | { type: 'source'; id: string };

export interface RelationTuple {
  subject: SubjectRef;
  relation: string; // v0: 'admin' | 'member' | 'approver'
  resource: ResourceRef;
}

export type DecisionStatus = 'candidate' | 'approved' | 'on_hold' | 'rejected' | 'retired';

export type DecisionValue =
  | {
      type: 'money';
      amount: number;
      currency: string;
      period?: 'monthly' | 'yearly' | 'one_time'; // 課金の単位（月額・年額・一括）
      tax?: 'excluded' | 'included';               // 税の扱い（税別・税込）
    }
  | { type: 'number'; value: number; unit?: string }
  | { type: 'date'; date: ISODate }
  | { type: 'text'; text: string };

/** Why a decision was made, as written in the conversation or a document (SC-30). Never made up. */
export interface DecisionReason {
  text: string;
  docId?: string; // doc:... when a document says it
  title?: string;
}

export interface SourceRef {
  adapterId: string;
  uri: string;
  title?: string;
  updatedAt?: ISODateTime;
  /** A candidate's source: the words there that say it was decided, as written (SC-53). */
  quote?: string;
}

/** Who raised a candidate (SC-53): the AI picked it up from a conversation or a document, or a person put it forward. */
export type DecisionOrigin = 'ai' | 'person';

/** Someone found that an approved decision seems to be over (SC-55). It still applies until a person ends it. */
export interface EndSuggestion {
  at: ISODateTime;
  by: SubjectRef;
  /** Where that is written, with the words there in `quote`. */
  source: SourceRef;
  /** The day it was over, when known. */
  endedOn?: ISODate;
}

export interface Decision {
  id: string;
  workspaceId: string;
  projectId: string;
  topicKey: string;
  label: string;
  value: DecisionValue;
  status: DecisionStatus;
  retiredReason?: 'superseded' | 'expired';
  /** The day it was decided (SC-51); `validFrom` is the day it starts to apply, `approvedAt` when the team approved it. */
  decidedOn?: ISODate;
  validFrom?: ISODate;
  validTo?: ISODate;
  recordedAt: ISODateTime;
  recordedBy: SubjectRef;
  approvedBy?: SubjectRef;
  approvedAt?: ISODateTime;
  sources: SourceRef[];
  classification: Classification;
  supersedes?: string;
  reason?: DecisionReason;
  /** Not there on records made before SC-53. */
  origin?: DecisionOrigin;
  /** What the person who approved or rejected it wrote then (SC-53): why they accept it, or why not. */
  outcomeNote?: string;
  /** A candidate: the approved decisions (on other topics) it replaces once nothing else that replaces them waits (#82). */
  replaces?: string[];
  /** A decision retired as superseded by decisions on other topics (#82). */
  replacedBy?: string[];
  /** It seems to be over; waiting for a person (SC-55). Kept after it is ended, as the grounds. */
  endSuggested?: EndSuggestion;
  /** A person said it still holds, and the grounds they had seen by then (SC-55). */
  endKept?: { at: ISODateTime; by: SubjectRef; seen: string[] };
}

export interface OpenItem {
  projectId: string;
  topicKey: string;
  label: string;
  note?: string;
  /** Read from a document (SC-23): the line that says it is not settled, and where it is. */
  source?: { docId: string; title: string; date: string; line: string };
}

export interface DecisionView {
  id: string;
  label: string;
  value: DecisionValue;
  status: DecisionStatus;
  decidedOn?: ISODate;
  validFrom?: ISODate;
  validTo?: ISODate;
  approvedAt?: ISODateTime;
  sources: SourceRef[];
  reason?: DecisionReason;
  /** What the approver wrote when approving (SC-53). */
  outcomeNote?: string;
  /** Why it no longer applies: replaced by a newer decision, or ended with nothing in its place (#10). */
  retiredReason?: 'superseded' | 'expired';
}

export interface Annotation {
  kind: 'superseded_value' | 'unapproved' | 'stale' | 'conflict';
  decisionId?: string;
  message: string;
}

export interface AnnotatedDocument {
  source: SourceRef;
  snippet: string;
  annotations: Annotation[];
}

export interface ContextPack {
  schema: 'context-pack/v0';
  requestId: string;
  generatedAt: ISODateTime;
  workspaceId: string;
  project?: { id: string; name: string; matchedBy: 'alias' | 'hint' | 'search' | 'contact' };
  /** The request named a project that does not exist (or is not this person's): nothing else is filled in (SC-50). */
  unknownProject?: { given: string; known: string[] };
  current: DecisionView[];
  previous: DecisionView[];
  open: OpenItem[];
  documents: AnnotatedDocument[];
  unavailableSources: { adapterId: string; reason: string }[];
  cautions: string[];
  /** Amounts that disagree across documents while the ledger has no approved amount (see conflicts.ts). */
  conflicts?: import('./conflicts').MoneyConflict[];
  /** Deadlines (納期・稼働日) that disagree across documents while the team has recorded none for that topic (#9). */
  dateConflicts?: import('./conflicts').DateConflict[];
  /** Current decisions that may be over: a person has yet to say (SC-55). */
  maybeEnded?: { label: string; why: string }[];
  /** Current decisions written with a condition or for the time being, not yet known to be over (SC-55). */
  conditional?: string[];
  /** Newer documents that state a decided amount different from the current one; not recorded until approved (SC-23). */
  docCandidates?: import('./conflicts').DocCandidate[];
  /** The project's story in date order, when the request asks about it ("これまでの経緯"). */
  history?: { entries: import('./history').HistoryEntry[]; omitted: number };
  citation: string;
  /** One line for the end of an answer that used the team's records (SC-32). Absent when nothing was found. */
  memoryLine?: string;
  ceiling: Classification;
  truncated: boolean;
}

export interface DestinationProfile {
  id: string;
  ceiling: Classification;
}

export interface SourceQuery {
  text: string;
  projectIds: string[];
  limit: number;
  locale: 'ja' | 'en';
  ceiling: Classification; // spike addition: classification filter applied inside the query
}

export interface SourceResult {
  source: SourceRef;
  snippet: string;
  projectId: string;
  classification?: Classification;
  score?: number;
}

export interface SourceAdapter {
  id: string;
  kind: string;
  capabilities: { scopeByProject: boolean; changeFeed: boolean };
  search(q: SourceQuery): Promise<SourceResult[]>;
  health(): Promise<{ ok: boolean; detail?: string }>;
}
