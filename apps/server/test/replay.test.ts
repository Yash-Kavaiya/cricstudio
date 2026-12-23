import { describe, expect, it } from 'vitest';
import { frameAt, replayVideo } from '../../web/src/compositor/replay';

const video = (name: string) => ({ name, readyState: 4, videoWidth: 640, videoHeight: 360 }) as any;
const person = (id: string, o = {}) => ({ id, role: 'guest', onStage: true, camOff: false, screenSharing: false, joinedAt: 1, ...o });

describe('instant replay', () => {
  it('finds the frame for a moment, also with uneven gaps', () => {
    const times = [100, 133, 400, 433];
    expect([0, 100, 140, 399, 400, 9999].map((t) => frameAt(times, t))).toEqual([0, 0, 1, 1, 2, 3]);
  });

  it('prefers the chosen camera, then spotlight, guests and the host', () => {
    const videos = new Map(['h', 'a', 'b'].map((id) => [id, { cam: video(id), screen: video(`${id}-screen`) }])) as any;
    const st = (o = {}, a = {}) => ({ participants: [person('h', { role: 'host', joinedAt: 0 }), person('a', a), person('b', { joinedAt: 2 })], spotlightId: null, ...o }) as any;
    const pick = (s: any) => (replayVideo(s, videos) as any)?.name;
    expect(pick(st())).toBe('a');
    expect(pick(st({ spotlightId: 'b' }))).toBe('b');
    expect(pick(st({ spotlightId: 'b', replay: { source: 'h' } }))).toBe('h');
    expect(pick(st({}, { screenSharing: true }))).toBe('a-screen');
    expect(pick(st({}, { camOff: true }))).toBe('b');
  });
});
