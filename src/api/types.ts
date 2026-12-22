/** Data model of the MkDocsEditor backend, see `openapi-description.yaml` in the backend repo. */

export interface DocumentModel {
  type: 'document'
  id: string
  /** File name without the `.md` extension. */
  name: string
  filesize: number
  modtime: string
  /** Path relative to the docs folder, e.g. `Foo/Bar.md` (newer backends). */
  path?: string
  /** The page name as MkDocs shows it (backends with `page-meta`); see `pageTitle`. */
  title?: string
  /** The front matter as the backend read it (backends with `page-meta`). */
  meta?: ServerPageMeta
  /** A page of this browser the server does not have yet. */
  local?: LocalItem
}

/**
 * Where a page or folder of this browser stands that the server does not have yet
 * (`docs/offline-resources.md` section 7): `staged` until the server created it, `rejected` when
 * it refused (`reason`), `done` for the moment until the tree has it.
 */
export interface LocalItem {
  reservationId: string
  state: 'staged' | 'rejected' | 'done'
  reason?: string
  message?: string
}

/** `meta` of a document: what its front matter says, `null` or empty where it says nothing. */
export interface ServerPageMeta {
  title: string | null
  description: string | null
  icon: string | null
  status: string | null
  tags: string[]
  searchExclude: boolean
  /** `qr-codes`: the valid QR code keys of the page (`docs/qr.md`). */
  qr?: QrKey[]
}

/** A QR code key in the front matter of a page, with its optional label. */
export interface QrKey {
  key: string
  label: string | null
}

/** A page with its title, as the QR code answers list it. */
export interface QrItem {
  item: ItemRef
  title: string
}

/** `GET /qr/{key}/`: the one page with the key. */
export interface QrCode extends QrItem, QrKey {
  /** RFC 3339, null if never scanned. */
  lastScannedAt: string | null
}

/** A key on more than one page (409 `qr-conflict`). */
export interface QrConflict {
  key: string
  items: QrItem[]
  lastScannedAt: string | null
}

/** A key that a page had, but none has now (410 `qr-gone`). */
export interface QrGone extends QrKey {
  lastPath: string
  lastScannedAt: string | null
}

/** `GET /qr/`. */
export interface QrCodes {
  codes: QrCode[]
  conflicts: QrConflict[]
  invalid: (QrItem & { value: string })[]
  gone: QrGone[]
}

/** Kind of a resource, for icons and pickers (`docs/references.md` section 9). */
export type ResourceKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'archive' | 'other'

export interface ResourceModel {
  type: 'resource'
  id: string
  /** File name including the extension. */
  name: string
  filesize: number
  modtime: string
  /** Newer backends: path relative to the docs folder, MIME type, kind, thumbnail support. */
  path?: string
  mimeType?: string
  kind?: ResourceKind
  thumbnail?: boolean
  /**
   * Newer backends: the resource can be shown as a 3D model (`getResourceModel`), an STL file
   * or an OpenSCAD file the backend renders. With `thumbnail`, it also has a still of the model.
   */
  model?: boolean
  /**
   * Newer backends: changes when the model changes, also an OpenSCAD file through the files it
   * includes or imports. Without it, the modification time and size of the file.
   */
  modelRevision?: string
  /**
   * Only on this device: a file that is not on the server yet, shown from the client's staging
   * (`docs/offline-resources.md` of the backend, section 20). Never sent by the server.
   */
  pending?: PendingResource
}

/** Where a file that is not on the server yet stands. */
export interface PendingResource {
  reservationId: string
  /**
   * `staged`: on this device only; `registered`: the server reserved its path; `uploading`: its
   * bytes are on their way; `rejected`: the server refused it (`reason`).
   */
  state: 'staged' | 'registered' | 'uploading' | 'rejected'
  /** Bytes the server has. */
  received?: number
  reason?: string
  message?: string
  /**
   * Who uploads it, for a file another browser registered (`GET /reservations/`): only that
   * browser has its bytes. Absent for the files of this browser.
   */
  uploader?: ReservationUploader & { device?: string }
  /** A new version of this file (its id), which keeps showing the old one until it is there. */
  replaces?: string
  /**
   * The path the links were written with, when the server placed the file elsewhere (a name
   * taken): it resolves there too until the server rewrote the links. Files of this browser only.
   */
  requestedPath?: string
  /** The pages whose links to it this browser wrote. Files of this browser only. */
  documentIds?: string[]
}

/** The account that registered a file. */
export interface ReservationUploader {
  accountId: string
  displayName: string
  color: string
}

/** A page a file's link was inserted into, for `POST /reservations/`. */
export interface ReservationDocument {
  /** The uuid of the page's Automerge state; else `id` and `epoch`. */
  uuid?: string
  id?: string
  epoch?: string
  /** The actor of the session that inserted the link. */
  actorId: string
  /** The path of the page as the client knows it. */
  path?: string
  /** The link destination the client wrote. */
  destination?: string
}

/**
 * An item to register at `POST /reservations/`: a file (`resource`, with `sha256`, `size`,
 * `mimeType`, `mode`), a page created offline (`document`, with `documentState`) or a folder
 * created offline (`section`, the path only).
 */
export interface ReservationItem {
  reservationId: string
  type: 'resource' | 'document' | 'section'
  path: string
  sha256?: string
  size?: number
  mimeType?: string
  /**
   * `replace`: a new version of the file the client knew at `path`, with `base`, the version it
   * replaced, and no `documents` (`docs/offline-resources.md` section 14).
   */
  mode?: 'create' | 'replace'
  base?: { sha256: string }
  /** Pages: base64 of the Automerge `save()` of the page. */
  documentState?: string
  documents?: ReservationDocument[]
}

/**
 * The version that stayed when a replace found another version than its base: the new one went
 * next to it. As it was when the server decided, for the notice.
 */
export interface KeptBothVersion {
  id: string
  path: string
  sha256: string
  size: number
  modtime: string
  /** The author of its last commit; absent without git. */
  changedBy?: RevisionAuthor
}

/** The answer for one item of `POST /reservations/`. */
export interface ReservationResult {
  reservationId: string
  state: 'registered' | 'done' | 'rejected'
  /** The final path, until a move changes it. */
  path?: string
  id?: string
  renamed: boolean
  /** `registered`: the bytes the server has already. */
  received?: number
  /** `done`: the file. */
  resource?: ResourceModel
  /** A replace that found another version: that one stayed, the new one is at `path`. */
  keptBoth?: KeptBothVersion
  /** A replace whose file had been deleted: the new version brings it back. */
  recreated?: boolean
  /** Pages, `done`: the epoch of the adopted page. */
  epoch?: string
  /** Pages, `done`: the heads the server adopted, those of the bytes of the first registration. */
  heads?: string[]
  reason?: string
  message?: string
  /** `rejected` with `invalid`: the malformed field (`size`, `documents[0].actorId`, ...). */
  field?: string
}

/** A file registration of `GET /reservations/`. */
export interface Reservation {
  reservationId: string
  type: 'resource'
  path: string
  id: string
  state: 'registered' | 'receiving' | 'done' | 'rejected' | 'expired' | 'cancelled'
  size: number
  received: number
  mimeType: string
  uploader: ReservationUploader
  device: string
  createdAt: string
  updatedAt: string
  expiresAt?: string
  reason?: string
  message?: string
}

/** The answer of `PUT /reservations/{id}/content/`. */
export type ReservationUpload =
  | { kind: 'chunk'; received: number }
  | { kind: 'done'; resource: ResourceModel | null; result: ReservationResult | null }

export interface SectionModel {
  type: 'section'
  id: string
  name: string
  /** Newer backends: path relative to the docs folder (`""` for the root). */
  path?: string
  /** Newer backends: id of the index document (`index.md`, else `README.md`), or `""`. */
  index?: string
  subsections: SectionModel[]
  documents: DocumentModel[]
  resources: ResourceModel[]
  /** A folder of this browser the server does not have yet. */
  local?: LocalItem
}

export type TreeItem = SectionModel | DocumentModel | ResourceModel
export type ItemType = TreeItem['type']

/** A short description of an item (`docs/references.md` section 4). */
export interface ItemRef {
  type: ItemType
  id: string
  /** Path relative to the docs folder. */
  path: string
  name: string
}

/** An item whose id changed through a move or rename (`docs/references.md` section 5). */
export interface MovedItem {
  type: ItemType
  oldId: string
  newId: string
  oldPath: string
  newPath: string
}

type ReferenceKind = 'link' | 'image' | 'definition' | 'html'

/** One reference in a document (`docs/references.md` section 4). */
interface Reference {
  kind: ReferenceKind
  /** 1-based line and column. */
  line: number
  column: number
  /** As written, including `?query` and `#anchor`. */
  destination: string
  anchor: string
  status: 'ok' | 'broken'
  target: ItemRef | null
  reason?: 'not-found' | 'outside-docs'
  /** The resolved path that does not exist (broken only). */
  path?: string
  /** The moved item behind a broken path, and the destination that would fix it. */
  movedTo?: ItemRef
  suggestedDestination?: string
}

/** A reference to an item from a document ("used by"). */
export interface Backlink {
  source: ItemRef
  kind: ReferenceKind
  line: number
  column: number
  destination: string
  anchor: string
  target: ItemRef
  /** Section backlinks: the source is inside the section and moves along. */
  internal: boolean
}

export interface BrokenReference extends Reference {
  source: ItemRef
}

/** `POST /move/` (`docs/references.md` section 5). */
export interface MoveRequest {
  type: ItemType
  id: string
  /** Target section; leave out to rename in place. */
  parent?: string
  /** New name (documents without `.md`); leave out to keep the name. */
  name?: string
  dryRun?: boolean
  updateReferences?: boolean
}

/** A changed line: 1-based number in the text before the move. */
interface LineEdit {
  line: number
  before: string
  after: string
}

export interface MoveResult {
  dryRun: boolean
  type: ItemType
  oldId: string
  newId: string
  oldPath: string
  newPath: string
  /** The item after the move (absent in a dry run). */
  item?: TreeItem
  moved: MovedItem[]
  documents: {
    documentId: string
    newDocumentId: string
    path: string
    newPath: string
    edits: LineEdit[]
  }[]
  config: (LineEdit & { file: string })[]
  commit?: string
}

/** `GET /moved/{id}/`: where an old id points now. */
export interface MovedTo {
  oldId: string
  type: ItemType
  item: ItemRef
  movedAt: string
}

/** `GET /auth/whoami/` */
export interface WhoAmI {
  id?: string
  username: string
  displayName?: string
  role?: 'admin' | 'editor' | 'reader'
  color?: string
  /** Hash of the profile picture, see `avatarUrl`; null without one, absent on older servers. */
  avatar?: string | null
  authMethod?: 'session' | 'app-token' | 'basic' | 'anonymous'
  secondFactorSetupRequired?: boolean
  sessionId?: string
  /** The session belongs to a kiosk account (also while it acts as a family member). */
  kiosk?: boolean
  /** While a kiosk acts as a family member: the kiosk account itself. */
  kioskAccount?: Omit<WhoAmI, 'kioskAccount' | 'actingUntil'>
  /** While a kiosk acts as a family member: when it goes back to the kiosk account. */
  actingUntil?: string
}

/** A websocket ticket: single use, valid for 60 seconds. */
export interface WsTicket {
  ticket: string
  expiresAt?: string
}

/** Binding of an Automerge actor id to a user. Pseudo users `:disk` and `:server`. */
export interface ActorInfo {
  actorId: string
  username: string
  displayName?: string
  color?: string
  /** Present when an AI agent or script made the changes of this actor with an app token. */
  agent?: { tokenId: string; name: string }
}

export interface AuthorshipResponse {
  heads: string[]
  /** Positions in Unicode code points, `end` exclusive. */
  runs: { start: number; end: number; actorId: string; username: string }[]
}

export interface RevisionAuthor {
  name: string
  email: string
  /** Empty for authors who are not configured users. */
  username: string
  /** The account as it is now (newer backends); empty for authors without an account. */
  accountId?: string
  displayName?: string
  color?: string
  avatar?: string | null
}

/** A git commit that touched a document (`GET /document/{id}/history/`). */
export interface Revision {
  revision: string
  /** ISO timestamp */
  time: string
  author: RevisionAuthor
  coAuthors: RevisionAuthor[] | null
  message: string
  /** The file's path in that commit (history follows renames). */
  path: string
  /** Names of the app tokens (agents, scripts) that made changes in this commit. */
  appTokens?: string[]
  /** The app tokens of this commit with the account they act for (newer backends). */
  agents?: { name: string; accountId: string }[]
  /** What the commit changed, like a feed entry's summary (newer backends). */
  summary?: { linesAdded: number; linesRemoved: number; headings: string[] }
}

/** A line of a structured diff: unchanged, removed or added. */
export interface HunkLine {
  op: ' ' | '-' | '+'
  text: string
}

/**
 * A block of changes with up to 3 unchanged lines around it (`format=json` of
 * `GET /document/{id}/history/diff/`, backend `docs/history.md`).
 */
export interface DiffHunk {
  /** The heading at or above the first changed line, in the new text; null without one. */
  heading: string | null
  /** Which heading with this text it is, from 1; 0 without a heading. */
  headingOccurrence: number
  /** `newStart` minus the heading's line, or `newStart - 1` without one; negative above it. */
  offset: number
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: HunkLine[]
}

/**
 * What changed in a document since a user last saw it (`GET /document/{id}/changes/`), up to
 * the live text.
 */
export interface DocumentChanges {
  /** When the user last saw it and what they saw; null if they never did (then no hunks). */
  since: { time: string; seenToken: string } | null
  /** The revision of the live text these changes go to; `PUT …/seen/` after showing them. */
  seenToken: string
  /** Who changed it since, with the agents (token names) they used. */
  authors: (ActivityPerson & { agents: string[] })[]
  hunks: DiffHunk[]
  summary: { linesAdded: number; linesRemoved: number; headings: string[] }
}

/** Whether a commit's change can be undone now (`GET …/history/{rev}/revert/`, changes nothing). */
export interface RevertCheck {
  possible: boolean
  /** Why not: `nothing-to-revert` or `revert-conflict` (then with the headings in the way). */
  code?: string
  details?: { headings?: (string | null)[] }
}

/** Who wrote lines of a document and when (`GET /document/{id}/blame/`). */
export interface Blame {
  /** The revision of the text the lines belong to; may lag behind fast typing. */
  revision: string
  lines: number
  /** Consecutive lines of one commit, or of one person (and agent) not committed yet. */
  blocks: BlameBlock[]
}

export interface BlameBlock {
  /** 1-based and inclusive. */
  start: number
  end: number
  /** The lines differ from the last commit: written since, not in the history yet. */
  pending: boolean
  revision: string | null
  time: string | null
  message: string | null
  /** The commit's author, or who wrote most of a pending line; null if unknown. */
  author: ActivityPerson | null
  /** Names of the app tokens. */
  agents: string[]
}

/** Someone named on the dashboard, with the current name, colour and picture. */
export interface ActivityPerson {
  /** Absent for the server itself and for changes on disk. */
  accountId?: string
  username?: string
  displayName: string
  color: string
  avatar: string | null
}

/** A pinned page (`GET /pins/`). */
export interface Pin {
  documentId: string
  /** Relative to the docs folder, e.g. `guide/setup.md`. */
  path: string
  /** Without `.md`, as in the tree. */
  name: string
  /** The page name as MkDocs shows it (backends with `page-meta`). */
  title?: string
  pinnedBy: ActivityPerson
  pinnedAt: string
}

/** Family pins are for everyone (set by editors and admins), personal ones for this account. */
export type PinScope = 'family' | 'personal'

/** A search term of the account and when it was last used (`GET /search-history/`). */
export interface SearchHistoryEntry {
  term: string
  /** RFC 3339. */
  usedAt: string
}

/** A term removed from the history on a device. */
export interface SearchHistoryDeletion {
  term: string
  /** RFC 3339. */
  deletedAt: string
}

/** The changes a device made to the history since its last sync (`POST /search-history/sync/`). */
export interface SearchHistoryChanges {
  entries?: SearchHistoryEntry[]
  deleted?: SearchHistoryDeletion[]
  /** When the whole history was cleared; RFC 3339. */
  clearedAt?: string
}

export interface Pins {
  family: Pin[]
  personal: Pin[]
}

/** One change in the feed (`GET /feed/`). An editing session is one entry. */
export interface FeedEntry {
  id: string
  /** The last change of the entry. */
  time: string
  kind: 'edited' | 'created' | 'moved' | 'deleted'
  itemType: 'document' | 'section'
  /** Only for a page that still exists at `path`: its current id. Folders are found by path. */
  documentId?: string
  path: string
  /** The page name of the document at `path`; null when there is none (`page-meta`). */
  title?: string | null
  /** Only for `moved`. */
  oldPath?: string
  authors: ActivityPerson[]
  /** Only for `edited`: the headings of the sections the change touched, in document order. */
  summary?: {
    linesAdded: number
    linesRemoved: number
    headings: string[]
    /** `feed-ranges`: the first 16 hex digits of SHA-256 over the text after the edit. */
    textHash?: string
    /** `feed-ranges`: the changed lines; null for entries recorded before, [] for none. */
    ranges?: FeedRange[] | null
  }
  /** Only with `includeHidden`: the folder's changes are not shown to this account by default. */
  hidden?: boolean
}

/** Lines an edit changed, see `docs/dashboard.md` of the backend, "Changed lines". */
export interface FeedRange {
  line: number
  count: number
  heading: string | null
  headingOccurrence: number
  offset: number
}

export type FeedKind = FeedEntry['kind']
/** The accounts a folder's changes show to in the feed, set on the folder itself. */
export interface FeedAudience {
  sectionId: string
  path: string
  /** Everyone, also below a folder with fewer accounts. */
  everyone: boolean
  /** Without `everyone`: the accounts, at least one. */
  accountIds: string[]
}

/** The accounts a page's changes show to in the feed, set on the page itself. */
export interface FeedDocumentAudience {
  documentId: string
  /** Relative to the docs folder: `a/b.md`. */
  path: string
  everyone: boolean
  accountIds: string[]
}

/** `GET /feed/audiences/` (`feed-audience`): the folders with a setting, and whom to pick from. */
export interface FeedAudiences {
  audiences: FeedAudience[]
  /** The pages with their own setting (`feed-audience-documents`). */
  documents?: FeedDocumentAudience[]
  /** The active accounts; empty for readers, who cannot change the audience. */
  accounts: ActivityPerson[]
}

export type FeedAuthor = 'me' | 'others' | 'external'

/**
 * What `GET /feed/` keeps, on servers with `feed-filters` (`docs/dashboard.md` of the backend,
 * "Filters"). The server filters before it pages, so the client never filters loaded pages.
 */
export interface FeedFilter {
  kinds?: readonly FeedKind[]
  itemType?: FeedEntry['itemType']
  /** Only entries whose page or folder is in the tree now; never `deleted` ones. */
  exists?: boolean
  /** Entries with at least one author of these: this account, other accounts, disk and server. */
  authors?: readonly FeedAuthor[]
  /** Also the entries of folders whose changes are not shown to this account (`feed-audience`). */
  includeHidden?: boolean
}

export interface FeedPage {
  entries: FeedEntry[]
  /** Cursor for the next (older) page, null at the end. */
  next: string | null
}

export type * from './authTypes'
