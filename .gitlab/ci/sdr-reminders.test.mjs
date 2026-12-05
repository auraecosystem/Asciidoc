import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  buildDigest,
  buildReminders,
  countUnresolvedThreads,
  daysBetween,
  excludeLabels,
  fetchUnresolvedThreads,
  toSdr,
  toUtcDate,
} from './sdr-reminders.mjs'

const TODAY = '2026-11-16'

function mr ({ iid = 1, draft = false, opened = '2026-11-11', mergeAfter = '2026-11-25T00:00:00.000Z' } = {}) {
  let description = 'Relates to #1\n\n'
  if (opened) description = `Review window opened: ${opened}\n\n${description}`
  return {
    iid,
    title: `add SDR-${iid}`,
    web_url: `https://gitlab.example/mr/${iid}`,
    draft,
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

  it('is blocked when the MR has unresolved threads', () => {
    const sdr = toSdr(mr(), 2)
    assert.equal(sdr.unresolvedThreads, 2)
    assert.equal(sdr.blocked, true)
  })

  it('ignores the blocking_discussions_resolved attribute of the MR', () => {
    assert.equal(toSdr({ ...mr(), blocking_discussions_resolved: true }, 1).blocked, true)
    assert.equal(toSdr({ ...mr(), blocking_discussions_resolved: false }, 0).blocked, false)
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

  it('reports the unresolved threads a few days before the window closes', () => {
    const dates = { opened: '2026-11-05', mergeAfter: '2026-11-19T00:00:00Z' }
    const sdrs = [toSdr(mr({ iid: 1, ...dates }), 1), toSdr(mr({ iid: 2, ...dates }), 6)]
    const messages = buildReminders(sdrs, TODAY, 3)
    assert.match(messages[0], /It's currently blocked by an unresolved thread\.$/)
    assert.match(messages[1], /It's currently blocked by 6 unresolved threads\.$/)
  })

  it('reports the outcome on the day the window closes', () => {
    const sdrs = [
      toSdr(mr({ iid: 1, opened: '2026-11-02', mergeAfter: '2026-11-16T00:00:00Z' })),
      toSdr(mr({ iid: 2, opened: '2026-11-02', mergeAfter: '2026-11-16T00:00:00Z' }), 1),
      toSdr(mr({ iid: 3, opened: '2026-11-02', mergeAfter: '2026-11-16T00:00:00Z' }), 2),
    ]
    const messages = buildReminders(sdrs, TODAY, 3)
    assert.match(messages[0], /accepted and can be merged/)
    assert.match(messages[1], /blocked by an unresolved thread and can't be merged until it's resolved/)
    assert.match(messages[2], /blocked by 2 unresolved threads and can't be merged until they're resolved/)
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
      toSdr(mr({ iid: 2 }), 3),
      toSdr(mr({ iid: 3, opened: '2026-10-30', mergeAfter: '2026-11-13T00:00:00Z' })),
      toSdr(mr({ iid: 4, draft: true, opened: null, mergeAfter: null })),
      toSdr(mr({ iid: 5, mergeAfter: null })),
    ]
    const digest = buildDigest(sdrs, TODAY)
    assert.ok(digest.includes('**In review**\n- [add SDR-1]'))
    assert.ok(digest.includes('**Blocked by an unresolved thread**\n- [add SDR-2](https://gitlab.example/mr/2) (!2): 3 unresolved threads, window closes on'))
    assert.ok(digest.includes('**Window closed, ready to be merged**\n- [add SDR-3]'))
    assert.ok(digest.includes('**Being written**\n- [add SDR-4]'))
    assert.ok(digest.includes('**Needs attention**\n- [add SDR-5](https://gitlab.example/mr/5) (!5): no *Merge after* date'))
    assert.equal(digest.split('\n\n').length, 7)
  })

  it('returns nothing when there is no open SDR', () => {
    assert.equal(buildDigest([], TODAY), undefined)
  })
})

describe('unresolved threads', () => {
  function stubFetch (t, pages) {
    const requests = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      requests.push({ url, headers: options.headers, ...JSON.parse(options.body) })
      const page = pages[requests.length - 1]
      return { ok: page.status === undefined, status: page.status ?? 200, json: async () => page.body }
    })
    return requests
  }

  function page (nodes, endCursor) {
    return { body: { data: { project: { mergeRequests: { nodes, pageInfo: { hasNextPage: Boolean(endCursor), endCursor } } } } } }
  }

  it('subtracts the resolved threads from the resolvable threads', () => {
    assert.equal(countUnresolvedThreads({ resolvableDiscussionsCount: 7, resolvedDiscussionsCount: 1 }), 6)
    assert.equal(countUnresolvedThreads({ resolvableDiscussionsCount: 2, resolvedDiscussionsCount: 2 }), 0)
    assert.equal(countUnresolvedThreads({ resolvableDiscussionsCount: 0, resolvedDiscussionsCount: 0 }), 0)
  })

  it('fetches the count of each MR, page by page', async (t) => {
    const requests = stubFetch(t, [
      page([{ iid: '60', resolvableDiscussionsCount: 6, resolvedDiscussionsCount: 0 }], 'cursor'),
      page([{ iid: '44', resolvableDiscussionsCount: 0, resolvedDiscussionsCount: 0 }]),
    ])
    const counts = await fetchUnresolvedThreads('https://gitlab.example/api/graphql', 'group/project', [60, 44], 'secret')
    assert.deepEqual([...counts], [[60, 6], [44, 0]])
    assert.equal(requests.length, 2)
    assert.equal(requests[0].url, 'https://gitlab.example/api/graphql')
    assert.equal(requests[0].headers['PRIVATE-TOKEN'], 'secret')
    assert.deepEqual(requests[0].variables, { path: 'group/project', iids: ['60', '44'], after: null })
    assert.equal(requests[1].variables.after, 'cursor')
  })

  it('does not call the API when there is no MR', async (t) => {
    const requests = stubFetch(t, [])
    assert.equal((await fetchUnresolvedThreads('https://gitlab.example/api/graphql', 'group/project', [])).size, 0)
    assert.equal(requests.length, 0)
  })

  it('fails when the API returns an error or misses an MR', async (t) => {
    stubFetch(t, [
      { body: { errors: [{ message: 'boom' }] } },
      { status: 500, body: {} },
      { body: { data: { project: null } } },
      page([{ iid: '60', resolvableDiscussionsCount: 6, resolvedDiscussionsCount: 0 }]),
    ])
    const fetchThreads = () => fetchUnresolvedThreads('https://gitlab.example/api/graphql', 'group/project', [60, 44])
    await assert.rejects(fetchThreads, /GitLab GraphQL API error: 200 .*boom/)
    await assert.rejects(fetchThreads, /GitLab GraphQL API error: 500/)
    await assert.rejects(fetchThreads, /GitLab GraphQL API error: 200/)
    await assert.rejects(fetchThreads, /No thread count for MR\(s\): !44/)
  })
})
