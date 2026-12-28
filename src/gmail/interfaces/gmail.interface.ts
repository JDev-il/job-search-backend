
interface GmailMessageBody {
  data?: string;
  size: number;
}

export interface GmailTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  scope: string;
}

export interface GmailTokens {
  accessToken: string;
  refreshToken: string;
  expiry: Date;
}

// Gmail API response shapes
export interface GmailMessageRef {
  id: string;
  threadId: string;
}

export interface GmailMessageListResponse {
  messages?: GmailMessageRef[];
  nextPageToken?: string;
  resultSizeEstimate: number;
}

export interface GmailMessageHeader {
  name: string;
  value: string;
}

export interface GmailMessagePart {
  mimeType: string;
  headers?: GmailMessageHeader[];
  body?: GmailMessageBody;
  parts?: GmailMessagePart[];
}

export interface GmailMessageDetail {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  payload: GmailMessagePart;
}

// Gmail History API
export interface GmailHistoryMessageAdded {
  message: GmailMessageRef;
}

export interface GmailHistoryRecord {
  id: string;
  messages?: GmailMessageRef[];
  messagesAdded?: GmailHistoryMessageAdded[];
}

export interface GmailHistoryResponse {
  history?: GmailHistoryRecord[];
  historyId: string;
  nextPageToken?: string;
}

/** What one history read returned: the new messages, and how far the read reached. */
export interface GmailHistoryRead {
  messageIds: string[];
  /**
   * The mailbox's own history id as of the last page read. Everything up to it was
   * covered by this read, so it is where the cursor may move to (not the id a push
   * announced, which can be behind it or, rarely, ahead of what Gmail returns).
   * Absent only if Gmail left it out of the response.
   */
  readToHistoryId?: string;
}

// users.getProfile: `historyId` is the mailbox's current history id
export interface GmailProfileResponse {
  emailAddress: string;
  messagesTotal?: number;
  threadsTotal?: number;
  historyId: string;
}

// Gmail Watch API
export interface GmailWatchResponse {
  historyId: string;
  expiration: string;
}
export type GmailConnectionStatus = 'connected' | 'missing' | 'mismatched' | 'expired';

export type GmailConnectResult = 'connected' | 'declined' | 'mismatch' | 'failed';

export interface GmailStatusResponse {
  status: GmailConnectionStatus;
  gmailEmail: string | null;
  /** Google consent URL; null while connected. */
  authUrl: string | null;
}
