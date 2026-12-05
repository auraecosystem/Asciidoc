#!/usr/bin/env node
/**
 * Post SDR review reminders and a weekly digest of open SDRs on Zulip.
 *
 * The state of each SDR is read from its merge request (MR) on GitLab,
 * as described in process/sdr-process.adoc:
 *
 * - the MR has the `requires SDR` label;
 * - the review window opening date is a line of the MR description:
 *   `Review window opened: YYYY-MM-DD`;
 * - the review window closing date is the "Merge after" date of the MR;
 * - an objection is an unresolved thread. The threads are counted with the
 *   GraphQL API, since the `blocking_discussions_resolved` attribute of the
 *   REST API depends on a project setting and can be outdated in the list of MRs.
 *
 * Each run posts the daily reminders (a few days before a review window closes,
 * and on the day it closes), and the digest on the configured day of the week.
 * The script has no dependencies.
 *
 * Environment variables:
 *
 *   CI_API_V4_URL, CI_PROJECT_ID  GitLab API URL and project (set by GitLab CI)
 *   CI_API_GRAPHQL_URL, CI_PROJECT_PATH
 *                                 GitLab GraphQL API URL and project path (set by GitLab CI)
 *   GITLAB_API_TOKEN              optional, only needed if the project isn't public
 *   SDR_LABEL                     label of SDR MRs (default: requires SDR)
 *   SDR_EXCLUDED_LABELS           comma-separated labels of MRs to ignore (default: status::hold)
 *   SDR_REMINDER_DAYS             days before the closing date to send the reminder (default: 3)
 *   SDR_DIGEST_WEEKDAY            ISO day of the week of the digest, 1 is Monday (default: 1)
 *   SDR_REMINDERS_MODE            auto (default), digest, reminders, or all
 *   ZULIP_SITE                    URL of the Zulip server
 *   ZULIP_BOT_EMAIL               email of the Zulip bot
 *   ZULIP_BOT_API_KEY             API key of the Zulip bot
 *   ZULIP_STREAM                  channel to post to (default: asciidoc-lang)
 *   ZULIP_TOPIC                   topic to post to (default: SDR reviews)
 *   ZULIP_MENTION                 optional mention added to reminders, e.g. @*implementers*
 *   SDR_TODAY                     optional date (YYYY-MM-DD) used instead of today, for testing
 *   DRY_RUN                       if set to true, print the messages instead of posting them
 */

import { fileURLToPath } from 'node:url'

export const REVIEW_WINDOW_DAYS = 14
export const MAX_REVIEW_PERIOD_DAYS = 28
const OPENED_RX = /^\s*Review window opened:\s*(\d{4}-\d{2}-\d{2})\s*$/im
const DAY_MS = 24 * 60 * 60 * 1000

/** Return the UTC date (YYYY-MM-DD) of an ISO 8601 timestamp, such as 2026-11-25T00:00:00.000Z. */
export function toUtcDate (value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`)
  return date.toISOString().slice(0, 10)
}

/** Return the number of days from one date (YYYY-MM-DD) to another. */
export function daysBetween (from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS)
}

export function formatDays (days) {
  if (days === 0) return 'today'
  if (days === 1) return 'tomorrow'
  if (days > 1) return `in ${days} days`
  return `${-days} day${days < -1 ? 's' : ''} ago`
}

/** Return the MRs that have none of the excluded labels. */
export function excludeLabels (mrs, excludedLabels) {
  return mrs.filter((mr) => !(mr.labels || []).some((label) => excludedLabels.includes(label)))
}

export function formatThreads (count) {
  return count === 1 ? 'an unresolved thread' : `${count} unresolved threads`
}

/** Return the state of an SDR from its MR and the number of unresolved threads on that MR. */
export function toSdr (mr, unresolvedThreads = 0) {
  const match = OPENED_RX.exec(mr.description || '')
  const sdr = {
    iid: mr.iid,
    title: mr.title,
    url: mr.web_url,
    draft: Boolean(mr.draft || mr.work_in_progress),
    unresolvedThreads,
    blocked: unresolvedThreads > 0,
    opened: match ? match[1] : undefined,
    closes: mr.merge_after ? toUtcDate(mr.merge_after) : undefined,
  }
  sdr.link = `[${sdr.title}](${sdr.url}) (!${sdr.iid})`
  sdr.problems = checkSdr(sdr)
  return sdr
}

function checkSdr (sdr) {
  if (sdr.draft) return []
  const problems = []
  if (!sdr.closes) problems.push('no *Merge after* date')
  if (!sdr.opened) problems.push('no `Review window opened:` line in the description')
  if (sdr.opened && sdr.closes) {
    const length = daysBetween(sdr.opened, sdr.closes)
    if (length < REVIEW_WINDOW_DAYS) problems.push(`review window shorter than ${REVIEW_WINDOW_DAYS} days`)
    if (length > MAX_REVIEW_PERIOD_DAYS) problems.push(`review period longer than ${MAX_REVIEW_PERIOD_DAYS} days`)
  }
  return problems
}

export function buildDigest (sdrs, today) {
  if (!sdrs.length) return undefined
  const sections = {
    'In review': [],
    'Blocked by an unresolved thread': [],
    'Window closed, ready to be merged': [],
    'Being written': [],
    'Needs attention': [],
  }
  const sorted = [...sdrs].sort((a, b) => (a.closes || '9999').localeCompare(b.closes || '9999') || a.iid - b.iid)
  for (const sdr of sorted) {
    if (sdr.problems.length) sections['Needs attention'].push(`- ${sdr.link}: ${sdr.problems.join(', ')}`)
    if (sdr.draft) {
      sections['Being written'].push(`- ${sdr.link}`)
    } else if (sdr.closes) {
      const days = daysBetween(today, sdr.closes)
      if (sdr.blocked) {
        sections['Blocked by an unresolved thread'].push(
          `- ${sdr.link}: ${formatThreads(sdr.unresolvedThreads)}, window closes on ${sdr.closes} (${formatDays(days)})`
        )
      } else if (days > 0) {
        sections['In review'].push(`- ${sdr.link}: window closes on ${sdr.closes} (${formatDays(days)})`)
      } else {
        sections['Window closed, ready to be merged'].push(`- ${sdr.link}: window closed on ${sdr.closes}`)
      }
    }
  }
  const lines = [`**Weekly SDR digest (${today})**`]
  for (const [heading, items] of Object.entries(sections)) {
    if (items.length) lines.push('', `**${heading}**`, ...items)
  }
  lines.push(
    '',
    'To object, open a thread on the MR with a reason, ideally with an alternative. ' +
      'To request an extension, comment on the MR with what you need to check.'
  )
  return lines.join('\n')
}

export function buildReminders (sdrs, today, reminderDays, mention = '') {
  const prefix = mention ? `${mention} ` : ''
  const messages = []
  for (const sdr of [...sdrs].sort((a, b) => a.iid - b.iid)) {
    if (sdr.draft || !sdr.closes) continue
    const days = daysBetween(today, sdr.closes)
    if (days === reminderDays) {
      const status = sdr.blocked
        ? `It's currently blocked by ${formatThreads(sdr.unresolvedThreads)}.`
        : 'This is the last chance to raise a justified objection (as a thread on the MR) or to request a motivated extension.'
      messages.push(`${prefix}The review window of ${sdr.link} closes on ${sdr.closes} (${formatDays(days)}). ${status}`)
    } else if (days === 0) {
      const status = sdr.blocked
        ? `It's blocked by ${formatThreads(sdr.unresolvedThreads)} and can't be merged until ${sdr.unresolvedThreads === 1 ? "it's" : "they're"} resolved.`
        : "With no unresolved thread, it's accepted and can be merged."
      messages.push(`The review window of ${sdr.link} closes today. ${status}`)
    }
  }
  return messages
}

export async function fetchSdrMrs (apiUrl, projectId, label, token) {
  const headers = token ? { 'PRIVATE-TOKEN': token } : {}
  const mrs = []
  let page = '1'
  while (page) {
    const query = new URLSearchParams({ state: 'opened', labels: label, per_page: '100', page })
    const response = await fetch(`${apiUrl}/projects/${encodeURIComponent(projectId)}/merge_requests?${query}`, { headers })
    if (!response.ok) throw new Error(`GitLab API error: ${response.status} ${await response.text()}`)
    mrs.push(...(await response.json()))
    page = response.headers.get('x-next-page')
  }
  return mrs
}

const THREADS_QUERY = `query ($path: ID!, $iids: [String!], $after: String) {
  project(fullPath: $path) {
    mergeRequests(iids: $iids, first: 100, after: $after) {
      nodes { iid resolvableDiscussionsCount resolvedDiscussionsCount }
      pageInfo { hasNextPage endCursor }
    }
  }
}`

/** Return the number of unresolved threads of a MR, as reported by the GraphQL API. */
export function countUnresolvedThreads (node) {
  return Math.max(0, (node.resolvableDiscussionsCount || 0) - (node.resolvedDiscussionsCount || 0))
}

/** Return a map from the iid of each MR to its number of unresolved threads. */
export async function fetchUnresolvedThreads (graphqlUrl, projectPath, iids, token) {
  const counts = new Map()
  if (!iids.length) return counts
  const headers = { 'Content-Type': 'application/json', ...(token ? { 'PRIVATE-TOKEN': token } : {}) }
  let after = null
  do {
    const response = await fetch(graphqlUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: THREADS_QUERY, variables: { path: projectPath, iids: iids.map(String), after } }),
    })
    const result = await response.json().catch(() => ({}))
    const mergeRequests = result.data?.project?.mergeRequests
    if (!response.ok || result.errors || !mergeRequests) {
      throw new Error(`GitLab GraphQL API error: ${response.status} ${JSON.stringify(result.errors || result)}`)
    }
    for (const node of mergeRequests.nodes) counts.set(Number(node.iid), countUnresolvedThreads(node))
    after = mergeRequests.pageInfo.hasNextPage ? mergeRequests.pageInfo.endCursor : null
  } while (after)
  const missing = iids.filter((iid) => !counts.has(Number(iid)))
  if (missing.length) throw new Error(`No thread count for MR(s): ${missing.map((iid) => `!${iid}`).join(', ')}`)
  return counts
}

export async function postZulip ({ site, email, apiKey, stream, topic, content }) {
  const response = await fetch(`${site.replace(/\/$/, '')}/api/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${email}:${apiKey}`).toString('base64')}` },
    body: new URLSearchParams({ type: 'stream', to: stream, topic, content }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result.result !== 'success') {
    throw new Error(`Zulip API error: ${response.status} ${JSON.stringify(result)}`)
  }
}

async function main (env = process.env) {
  const today = env.SDR_TODAY || new Date().toISOString().slice(0, 10)
  const mode = env.SDR_REMINDERS_MODE || 'auto'
  if (!['auto', 'digest', 'reminders', 'all'].includes(mode)) throw new Error(`Unknown SDR_REMINDERS_MODE: ${mode}`)
  const dryRun = ['1', 'true', 'yes'].includes((env.DRY_RUN || '').toLowerCase())

  const mrs = await fetchSdrMrs(
    env.CI_API_V4_URL || 'https://gitlab.eclipse.org/api/v4',
    env.CI_PROJECT_ID || 'eclipse/asciidoc-lang/asciidoc-lang',
    env.SDR_LABEL ?? 'requires SDR',
    env.GITLAB_API_TOKEN
  )
  const excludedLabels = (env.SDR_EXCLUDED_LABELS ?? 'status::hold').split(',').map((label) => label.trim()).filter(Boolean)
  const sdrMrs = excludeLabels(mrs, excludedLabels)
  const unresolvedThreads = await fetchUnresolvedThreads(
    env.CI_API_GRAPHQL_URL || 'https://gitlab.eclipse.org/api/graphql',
    env.CI_PROJECT_PATH || 'eclipse/asciidoc-lang/asciidoc-lang',
    sdrMrs.map((mr) => mr.iid),
    env.GITLAB_API_TOKEN
  )
  const sdrs = sdrMrs.map((mr) => toSdr(mr, unresolvedThreads.get(mr.iid)))

  const messages = []
  const isoWeekday = new Date(`${today}T00:00:00Z`).getUTCDay() || 7
  const sendDigest = mode === 'digest' || mode === 'all' ||
    (mode === 'auto' && isoWeekday === Number(env.SDR_DIGEST_WEEKDAY || 1))
  if (sendDigest) {
    const digest = buildDigest(sdrs, today)
    if (digest) messages.push(digest)
  }
  if (mode !== 'digest') {
    messages.push(...buildReminders(sdrs, today, Number(env.SDR_REMINDER_DAYS || 3), env.ZULIP_MENTION || ''))
  }

  console.log(`${sdrs.length} open SDR MR(s), ${messages.length} message(s) to post`)
  const stream = env.ZULIP_STREAM || 'asciidoc-lang'
  const topic = env.ZULIP_TOPIC || 'SDR reviews'
  for (const content of messages) {
    if (dryRun) {
      console.log(`--- #${stream} > ${topic}\n${content}\n`)
    } else {
      await postZulip({ site: env.ZULIP_SITE, email: env.ZULIP_BOT_EMAIL, apiKey: env.ZULIP_BOT_API_KEY, stream, topic, content })
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message)
    process.exitCode = 1
  })
}
