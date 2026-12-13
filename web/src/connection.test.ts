import { ConnectionError, DisconnectReason } from 'livekit-client';
import { describe, expect, it } from 'vitest';
import { describeConnectError, describeEnd } from './connection';

describe('describeConnectError', () => {
  it('tells an ended call from an expired invitation and a full room', () => {
    expect(describeConnectError(ConnectionError.notAllowed('requested room does not exist', 404)).title).toBe('The call has ended');
    expect(describeConnectError(ConnectionError.notAllowed('room is full', 403)).title).toBe('This room is full');
    expect(describeConnectError(ConnectionError.notAllowed('token is expired', 401)).title).toBe('Your invitation expired');
  });

  it('blames blocked media, not the server, when only media fails', () => {
    expect(describeConnectError(ConnectionError.internal('could not establish pc connection')).title).toBe(
      'Audio and video could not get through',
    );
  });

  it('reports an unreachable server', () => {
    expect(describeConnectError(ConnectionError.serverUnreachable('down')).title).toBe('Could not reach the call server');
    expect(describeConnectError(ConnectionError.websocket('closed')).title).toBe('Could not reach the call server');
    expect(describeConnectError(new Error('anything')).title).toBe('Could not reach the call server');
  });

  it('explains a refusal during joining like an ended call', () => {
    expect(describeConnectError(ConnectionError.leaveRequest('left', DisconnectReason.PARTICIPANT_REMOVED)).title).toBe(
      'You were removed',
    );
  });
});

describe('describeEnd', () => {
  it('covers the common endings', () => {
    expect(describeEnd(DisconnectReason.CLIENT_INITIATED).title).toBe('You left the call');
    expect(describeEnd(DisconnectReason.ROOM_DELETED).title).toBe('The call has ended');
    expect(describeEnd(undefined).title).toBe('Connection lost');
  });
});
