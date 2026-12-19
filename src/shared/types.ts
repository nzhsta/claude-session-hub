export type SessionStatus = 'running' | 'recoverable' | 'archived' | 'issue';
export type Outcome = 'completed' | 'in_progress' | 'interrupted' | 'needs_confirmation';

export interface SessionItem {
  id: string;
  source: string;
  title: string;
  titleSource: 'manual' | 'ai' | 'native' | 'rule';
  titleStale: boolean;
  summary: string;
  summarySource: 'manual' | 'ai' | 'none';
  summaryStale: boolean;
  summaryGeneratedAt: number | null;
  aiTags: string[];
  manualTags: string[];
  outcome: Outcome | null;

  projectDir: string;
  projectName: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount: number;
  toolCallCount: number;
  sizeBytes: number;
  archived: boolean;
  running: boolean;
  health: 'ok' | 'orphan' | 'abnormal';
  parseError: string | null;
  status: SessionStatus;
  empty: boolean;
  hasManualTitle: boolean;
  hasManualSummary: boolean;
  /** True when the visible title or summary is missing or older than the session content. */
  needsAiUpdate: boolean;
}

export interface ConversationTurn {
  role: 'user' | 'assistant';
  text: string;
  at: number | null;
  tools?: string[];
}

export interface SessionDetail extends SessionItem {
  transcriptPath: string;
  files: { path: string; sizeBytes: number; updatedAt: number }[];
  runState: { pid: number; state: string } | null;
  titleNative: string | null;
  firstPrompt: string | null;
  aiError: string | null;
  turns: ConversationTurn[];
  turnsTruncated: boolean;
  contentRevision: string;
  commands: CommandSet | null;
  commandProblem: string | null;
  canResume: boolean;
  tags: string[];
}

export interface CommandSet {
  powershell: string;
  posix: string;
  executable: string;
}

export interface ProjectFacet {
  dir: string;
  name: string;
  count: number;
}

export interface SessionListResponse {
  items: SessionItem[];
  total: number;
  counts: { all: number; running: number; recoverable: number; archived: number; issue: number };
  projects: ProjectFacet[];
  scannedAt: number | null;
  scanning: boolean;
  lastScanError: string | null;
  aiRefresh: {
    pending: number;
    running: number;
  };
}

export interface BulkSummaryJob {
  id: string;
  state: 'running' | 'done' | 'cancelled';
  total: number;
  processed: number;
  updated: number;
  failed: number;
  skipped: number;
  waiting: number;
  cancelRequested: boolean;
  current: { sessionId: string; title: string } | null;
  startedAt: number;
  finishedAt: number | null;
  errors: { sessionId: string; title: string; message: string }[];
}

export interface FolderValidation {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  writable: boolean;
  isGit: boolean;
  gitRoot: string | null;
  knownSessions: number;
  problem: string | null;
}

export interface AppConfig {
  claudePath: string;
  scanRoots: string[];
  trashRetentionDays: number;
  exportDir: string;
  recentDirs: string[];
}

export interface TrashItem {
  id: string;
  sessionId: string;
  title: string;
  projectDir: string;
  deletedAt: number;
  expiresAt: number;
  itemCount: number;
  sizeBytes: number;
}

export interface LogEntry {
  at: string;
  level: string;
  category: string;
  message: string;
}

export interface LaunchResult {
  ok: boolean;
  message: string;
  mode: 'terminal' | 'clipboard' | 'copy' | 'termius';
  sessionId?: string;
  commands?: CommandSet;
}

export interface TermiusInfo {
  installed: boolean;
  termiusPath: string | null;
  bridgePath: string | null;
  configured: boolean;
  problem: string | null;
}

export interface Bootstrap {
  token: string;
  version: string;
  homeDir: string;
  config: AppConfig;
  claude: { found: boolean; path: string | null; error: string | null };
  platform: string;
}

export interface GenerateResult {
  title: string;
  summary: string;
  tags: string[];
  outcome: Outcome;
}
