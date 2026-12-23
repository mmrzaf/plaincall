import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, answerKnock, listKnocks, type Knock } from './api';
import { JoinRequests } from './joinRequests';

vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  answerKnock: vi.fn(),
  listKnocks: vi.fn(),
}));

const knock = (id: string): Knock => ({ id, name: id.toUpperCase() });

function setup() {
  const over = new AbortController();
  const arrivals: string[][] = [];
  const failed = vi.fn();
  const requests = new JoinRequests(
    'standup',
    'key',
    { changed: (arrived) => void (arrived.length > 0 && arrivals.push(arrived.map((k) => k.id))), failed },
    over.signal,
  );
  const pending = (): string[] => requests.pending.map((k) => k.id);
  return { requests, over, arrivals, failed, pending };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('JoinRequests', () => {
  it('points out only newcomers, and ignores an older list', async () => {
    const { requests, arrivals, pending } = setup();
    vi.mocked(listKnocks)
      .mockResolvedValueOnce({ version: 5, knocks: [knock('ada')] })
      .mockResolvedValueOnce({ version: 6, knocks: [knock('ada'), knock('gus')] })
      .mockResolvedValueOnce({ version: 4, knocks: [] });
    for (let i = 0; i < 3; i++) {
      void requests.refresh();
      await vi.runAllTimersAsync();
    }
    expect(arrivals).toEqual([['ada'], ['gus']]);
    expect(pending()).toEqual(['ada', 'gus']);
  });

  it('reads once more for a burst of changes, not once for each', async () => {
    const { requests } = setup();
    vi.mocked(listKnocks).mockResolvedValue({ version: 1, knocks: [] });
    for (let i = 0; i < 20; i++) void requests.refresh();
    await vi.runAllTimersAsync();
    expect(listKnocks).toHaveBeenCalledTimes(2);
  });

  it('tries again while the server is away or busy, and not once refused', async () => {
    const { requests, pending } = setup();
    vi.mocked(listKnocks)
      .mockRejectedValueOnce(new ApiError('offline', 'Offline', 0))
      .mockRejectedValueOnce(new ApiError('rate_limited', 'Busy', 429))
      .mockResolvedValueOnce({ version: 1, knocks: [knock('ada')] });
    void requests.refresh();
    await vi.runAllTimersAsync();
    expect(pending()).toEqual(['ada']);

    vi.mocked(listKnocks).mockReset().mockRejectedValue(new ApiError('forbidden', 'No', 403));
    void requests.refresh();
    await vi.runAllTimersAsync();
    expect(listKnocks).toHaveBeenCalledTimes(1);
  });

  it('stops reading when the call is over', async () => {
    const { requests, over } = setup();
    vi.mocked(listKnocks).mockRejectedValue(new ApiError('offline', 'Offline', 0));
    void requests.refresh();
    await vi.advanceTimersByTimeAsync(0);
    over.abort();
    await vi.runAllTimersAsync();
    expect(listKnocks).toHaveBeenCalledTimes(1);
  });

  it('takes an answered request off the list, and offers it again if the answer failed', async () => {
    const { requests, failed, pending } = setup();
    vi.mocked(listKnocks).mockResolvedValue({ version: 1, knocks: [knock('ada'), knock('gus')] });
    void requests.refresh();
    await vi.runAllTimersAsync();

    vi.mocked(answerKnock).mockRejectedValueOnce(new ApiError('offline', 'Offline', 0));
    const answering = requests.answer(knock('ada'), true);
    expect(pending()).toEqual(['gus']);
    await answering;
    expect(pending()).toEqual(['ada', 'gus']);
    expect(failed).toHaveBeenCalledTimes(1);

    // Somebody else answered first, or the guest gave up.
    vi.mocked(answerKnock).mockRejectedValueOnce(new ApiError('not_found', 'Gone', 404));
    await requests.answer(knock('gus'), false);
    expect(pending()).toEqual(['ada']);
  });
});
