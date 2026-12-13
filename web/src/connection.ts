import { ConnectionError, ConnectionErrorReason, DisconnectReason } from 'livekit-client';

export interface Explanation {
  title: string;
  message: string;
}

const UNREACHABLE: Explanation = {
  title: 'Could not reach the call server',
  message: 'Check your internet connection and try again. If it keeps happening, the call server may be down.',
};

/** Says, in plain words, why joining a call failed. */
export function describeConnectError(error: unknown): Explanation {
  if (!(error instanceof ConnectionError)) return UNREACHABLE;
  switch (error.reason) {
    case ConnectionErrorReason.NotAllowed:
      if (/does not exist/i.test(error.message)) {
        return { title: 'The call has ended', message: 'Rejoin to start again once a host is back.' };
      }
      if (/full/i.test(error.message)) {
        return { title: 'This room is full', message: 'Try again when someone leaves.' };
      }
      return { title: 'Your invitation expired', message: 'Try again to get a new one.' };
    case ConnectionErrorReason.LeaveRequest:
      return describeEnd(error.context as DisconnectReason | undefined);
    case ConnectionErrorReason.InternalError:
      // The call server answered, but audio and video could not get through.
      if (/pc connection|could not establish/i.test(error.message)) {
        return {
          title: 'Audio and video could not get through',
          message:
            'The call server answered, but this network seems to block the ports calls use. Try another network, or ask whoever runs this server about TURN.',
        };
      }
      return UNREACHABLE;
    default:
      return UNREACHABLE;
  }
}

/** Says why a call ended. */
export function describeEnd(reason?: DisconnectReason): Explanation {
  switch (reason) {
    case DisconnectReason.CLIENT_INITIATED:
      return { title: 'You left the call', message: 'You can rejoin whenever you like.' };
    case DisconnectReason.PARTICIPANT_REMOVED:
      return { title: 'You were removed', message: 'A host removed you from the call.' };
    case DisconnectReason.ROOM_DELETED:
    case DisconnectReason.ROOM_CLOSED:
      return { title: 'The call has ended', message: 'A host ended the call for everyone.' };
    case DisconnectReason.DUPLICATE_IDENTITY:
      return { title: 'You joined from somewhere else', message: 'This call continues in your other window or device.' };
    case DisconnectReason.SERVER_SHUTDOWN:
      return { title: 'The call server restarted', message: 'Rejoin to carry on.' };
    default:
      return { title: 'Connection lost', message: 'You were disconnected from the call. Check your connection and rejoin.' };
  }
}
