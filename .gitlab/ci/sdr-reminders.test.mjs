import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildDigest, buildReminders, daysBetween, excludeLabels, toSdr, toUtcDate } from './sdr-reminders.mjs'

const TODAY = '2026-11-16'

function mr ({ iid = 1, draft = false, opened = '2026-11-11', mergeAfter = '2026-11-25T00:00:00.000Z', resolved = true } = {}) {
  let description = 'Relates to #1\n\n'
  if (opened) description = `Review window opened: ${opened}\n\n${description}`
  return {
    iid,
    title: `add SDR-${iid}`,
    web_url: `https://gitlab.example/mr/${iid}`,
    draft,
    blocking_discussions_resolved: resolved,
    description,
    merge_after: mergeAfter,
  }
}

describe('dates', () => {
  it('converts a timestamp to a UTC date', () => {
    assert.equal(toUtcDate('2026-11-25T23:30:00.000Z'), '2026-11-25')
    assert.equal(toUtcDate('2026-11-26T00:30:00+01:00'), '2026-11-25')
  })

  it('counts the days between two dates', () => {
    assert.equal(daysBetween('2026-11-16', '2026-11-25'), 9)
    assert.equal(daysBetween('2026-11-16', '2026-11-13'), -3)
  })
})

describe('excludeLabels', () => {
  it('ignores the MRs with an excluded label', () => {
    const mrs = [
      { iid: 1, labels: ['requires SDR'] },
      { iid: 2, labels: ['requires SDR', 'status::hold'] },
      { iid: 3 },
    ]
    assert.deepEqual(excludeLabels(mrs, ['status::hold']).map((mr) => mr.iid), [1, 3])
    assert.deepEqual(excludeLabels(mrs, []).map((mr) => mr.iid), [1, 2, 3])
  })
})

describe('toSdr', () => {
  it('reads the state of the SDR from the MR', () => {
    const sdr = toSdr(mr())
    assert.equal(sdr.opened, '2026-11-11')
    assert.equal(sdr.closes, '2026-11-25')
    assert.equal(sdr.blocked, false)
    assert.deepEqual(sdr.problems, [])
  })

  it('reports problems', () => {
    assert.deepEqual(toSdr(mr({ mergeAfter: null })).problems, ['no *Merge after* date'])
    assert.deepEqual(toSdr(mr({ opened: null })).problems, ['no `Review window opened:` line in the description'])
    assert.deepEqual(toSdr(mr({ mergeAfter: '2026-11-20T00:00:00Z' })).problems, ['review window shorter than 14 days'])
    assert.deepEqual(toSdr(mr({ mergeAfter: '2026-12-10T00:00:00Z' })).problems, ['review period longer than 28 days'])
    assert.deepEqual(toSdr(mr({ draft: true, opened: null, mergeAfter: null })).problems, [])
  })
})

describe('buildReminders', () => {
  it('reminds a few days before the window closes', () => {
    const sdrs = [toSdr(mr({ opened: '2026-11-05', mergeAfter: '2026-11-19T00:00:00Z' }))]
    const messages = buildReminders(sdrs, TODAY, 3, '@*implementers*')
    assert.equal(messages.length, 1)
    assert.match(messages[0], /^@\*implementers\* The review window of/)
    assert.match(messages[0], /in 3 days/)
    assert.match(messages[0], /last chance/)
  })

  it('reports the outcome on the day the window closes', () => {
    const sdrs = [
      toSdr(mr({ iid: 1, opened: '2026-11-02', mergeAfter: '2026-11-16T00:00:00Z' })),
      toSdr(mr({ iid: 2, opened: '2026-11-02', mergeAfter: '2026-11-16T00:00:00Z', resolved: false })),
    ]
    const messages = buildReminders(sdrs, TODAY, 3)
    assert.match(messages[0], /accepted and can be merged/)
    assert.match(messages[1], /can't be merged until/)
  })

  it('ignores SDRs in review and drafts', () => {
    const sdrs = [toSdr(mr()), toSdr(mr({ draft: true, mergeAfter: '2026-11-19T00:00:00Z' }))]
    assert.deepEqual(buildReminders(sdrs, TODAY, 3), [])
  })
})

describe('buildDigest', () => {
  it('groups the SDRs by state', () => {
    const sdrs = [
      toSdr(mr({ iid: 1 })),
      toSdr(mr({ iid: 2, resolved: false })),
      toSdr(mr({ iid: 3, opened: '2026-10-30', mergeAfter: '2026-11-13T00:00:00Z' })),
      toSdr(mr({ iid: 4, draft: true, opened: null, mergeAfter: null })),
      toSdr(mr({ iid: 5, mergeAfter: null })),
    ]
    const digest = buildDigest(sdrs, TODAY)
    assert.ok(digest.includes('**In review**\n- [add SDR-1]'))
    assert.ok(digest.includes('**Blocked by an unresolved thread**\n- [add SDR-2]'))
    assert.ok(digest.includes('**Window closed, ready to be merged**\n- [add SDR-3]'))
    assert.ok(digest.includes('**Being written**\n- [add SDR-4]'))
    assert.ok(digest.includes('**Needs attention**\n- [add SDR-5](https://gitlab.example/mr/5) (!5): no *Merge after* date'))
    assert.equal(digest.split('\n\n').length, 7)
  })

  it('returns nothing when there is no open SDR', () => {
    assert.equal(buildDigest([], TODAY), undefined)
  })
})
