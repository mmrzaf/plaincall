export type Role = 'member' | 'guest';

export interface JoinGrant {
  /** WebSocket address of the media server. */
  url: string;
  token: string;
  role: Role;
  /** Proof to come back as the same participant if the connection breaks. */
  rejoin: string;
}

/** An error reported by the server, or a failure to reach it. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    /** The pending request to join, for the "knocking" code. */
    readonly request?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Whether an error is likely to pass: the network or the server is away, or busy. */
export function isPassing(error: ApiError): boolean {
  return error.status === 0 || error.status >= 500 || error.code === 'rate_limited';
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  key?: string;
  signal?: AbortSignal;
}

async function request<T>(path: string, { method = 'POST', body, key, signal }: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Authorization'] = `Bearer ${key}`;

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('network', 'Could not reach the server. Check your connection.', 0);
  }

  if (response.status === 204) return undefined as T;
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const failure = (payload ?? {}) as { code?: string; message?: string; request?: string };
    throw new ApiError(
      failure.code ?? 'error',
      failure.message ?? `The server returned an error (${response.status}).`,
      response.status,
      failure.request,
    );
  }
  return payload as T;
}

export interface JoinRequest {
  room: string;
  name: string;
  /** A member key, to join as a member. */
  key?: string;
  /** Continues a pending request to join a locked room. */
  request?: string;
  /** Lets the server hold the request until a host arrives or answers. */
  wait?: boolean;
  /** The proof from an earlier grant, to come back as the same participant. */
  rejoin?: string;
  signal?: AbortSignal;
}

/**
 * Asks to join a room. When a guest cannot join yet it throws an ApiError,
 * "waiting_for_host" or "knocking", and the caller asks again with `wait`,
 * which the server holds until a host arrives or answers.
 */
export function join({ room, name, key, request: pending, wait, rejoin, signal }: JoinRequest): Promise<JoinGrant> {
  return request<JoinGrant>('/api/join', {
    body: { room, name, key: key || undefined, request: pending, wait, rejoin },
    signal,
  });
}

/** Someone asking to join a locked room. */
export interface Knock {
  id: string;
  name: string;
}

/** The pending requests to join. A higher version is newer. */
export interface KnockList {
  version: number;
  knocks: Knock[];
}

const roomPath = (room: string, action: string): string => `/api/rooms/${encodeURIComponent(room)}/${action}`;

export function removeParticipant(room: string, identity: string, key: string): Promise<void> {
  return request<void>(roomPath(room, 'kick'), { body: { identity }, key });
}

/** Mutes one person's microphone. They can unmute themselves. */
export function muteParticipant(room: string, identity: string, key: string): Promise<void> {
  return request<void>(roomPath(room, 'mute'), { body: { identity }, key });
}

/** Mutes every guest's microphone. Members are left alone. */
export function muteGuests(room: string, key: string): Promise<{ muted: number }> {
  return request<{ muted: number }>(roomPath(room, 'mute'), { body: { all: true }, key });
}

export function endRoom(room: string, key: string): Promise<void> {
  return request<void>(roomPath(room, 'end'), { key });
}

export function setRoomLocked(room: string, locked: boolean, key: string): Promise<void> {
  return request<void>(roomPath(room, 'lock'), { body: { locked }, key });
}

export function listKnocks(room: string, key: string): Promise<KnockList> {
  return request<KnockList>(roomPath(room, 'knocks'), { method: 'GET', key });
}

/** Lets someone asking to join in, or turns them away. */
export function answerKnock(room: string, id: string, admit: boolean, key: string): Promise<void> {
  return request<void>(roomPath(room, `knocks/${encodeURIComponent(id)}`), { body: { admit }, key });
}
