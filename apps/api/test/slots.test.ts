import { describe, expect, it } from 'vitest';
import { fromMinutes, slots, toMinutes } from '../src/shop/slots.js';

const day = { start: toMinutes('09:00'), end: toMinutes('11:00') };

describe('slots', () => {
  it('offers every 15 minutes that fits before closing', () => {
    expect(slots(day, [], 30).map(fromMinutes)).toEqual(['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30']);
    expect(slots(day, [], 120).map(fromMinutes)).toEqual(['09:00']);
    expect(slots(day, [], 121)).toEqual([]);
    expect(slots(undefined, [], 30)).toEqual([]); // not working that day
  });

  it('skips anything overlapping a booking, but allows back-to-back', () => {
    const booked: [number, number][] = [[toMinutes('09:30'), toMinutes('10:00')]];
    expect(slots(day, booked, 30).map(fromMinutes)).toEqual(['09:00', '10:00', '10:15', '10:30']);
    expect(slots(day, booked, 45).map(fromMinutes)).toEqual(['10:00', '10:15']);
  });

  it('hides times already past today', () => {
    expect(slots(day, [], 30, { after: toMinutes('10:05') }).map(fromMinutes)).toEqual(['10:15', '10:30']);
  });
});
