import type { ApObject, ObjectFilterStat, PlanProgressItem, MosaicSplitResult, ApObjectType, ApSession, CreateApObjectDto, CreateApSessionDto, ApObjectSession, CreateApObjectSessionDto, ApExposure, ApFilter, ApPlan, ApPlanDetail, ApPlanSession, ApEquipment, CreateApEquipmentDto } from '../types'

const BASE = '/api'

const json = <T>(res: Response): Promise<T> => {
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  return res.json() as Promise<T>
}

// Like json(), but surfaces the server's `{ error }` message — for validation
// failures the user can act on (a bad mosaic layout, say).
const jsonWithError = async <T>(res: Response): Promise<T> => {
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`
    try { const body = await res.json() as { error?: string }; if (body.error) msg = body.error } catch {}
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

// Builds a `?equipment=ID` query suffix, omitted when no rig is active.
const eqQuery = (equipment?: number | null, lead = '?'): string =>
  equipment != null ? `${lead}equipment=${equipment}` : ''

/** Whether the server refuses writes. */
export const getMode = (): Promise<{ readOnly: boolean }> =>
  fetch(`${BASE}/mode`).then(json<{ readOnly: boolean }>)

export const getObjectTypes = (): Promise<ApObjectType[]> =>
  fetch(`${BASE}/object-types`).then(json<ApObjectType[]>)

export const getObjects = (equipment?: number | null): Promise<ApObject[]> =>
  fetch(`${BASE}/objects${eqQuery(equipment)}`).then(json<ApObject[]>)

export const createObject = (data: CreateApObjectDto): Promise<ApObject> =>
  fetch(`${BASE}/objects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonWithError<ApObject>)

export const updateObject = (id: number, data: Partial<Omit<ApObject, 'id'>>): Promise<ApObject> =>
  fetch(`${BASE}/objects/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonWithError<ApObject>)

export const splitMosaic = (
  id: number,
  data: { dryRun: boolean; name?: string; folder?: string | null; aliases?: string | null },
): Promise<MosaicSplitResult> =>
  fetch(`${BASE}/objects/${id}/split-mosaic`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonWithError<MosaicSplitResult>)

export const getObjectFilterStats =(id: number, equipment?: number | null): Promise<ObjectFilterStat[]> =>
  fetch(`${BASE}/objects/${id}/filter-stats${eqQuery(equipment)}`).then(json<ObjectFilterStat[]>)

export const getAllFilterStats = (equipment?: number | null): Promise<ObjectFilterStat[]> =>
  fetch(`${BASE}/objects/filter-stats${eqQuery(equipment)}`).then(json<ObjectFilterStat[]>)

export const getObjectPlanProgress = (id: number, equipment?: number | null): Promise<PlanProgressItem[]> =>
  fetch(`${BASE}/objects/${id}/plan-progress${eqQuery(equipment)}`).then(json<PlanProgressItem[]>)

export const assignToActivePlan = (id: number, equipment?: number | null): Promise<{ assigned: number }> =>
  fetch(`${BASE}/objects/${id}/assign-to-plan${eqQuery(equipment)}`, { method: 'POST' }).then(json<{ assigned: number }>)

export const reorderObjects = (ids: number[]): Promise<ApObject[]> =>
  fetch(`${BASE}/objects/reorder`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) }).then(json<ApObject[]>)

export const deleteObject = (id: number): Promise<void> =>
  fetch(`${BASE}/objects/${id}`, { method: 'DELETE' }).then(() => undefined)

export const updateSession = (id: number, data: Partial<Omit<ApSession, 'id'>>): Promise<ApSession> =>
  fetch(`${BASE}/sessions/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApSession>)

export const getSessions = (equipment?: number | null): Promise<ApSession[]> =>
  fetch(`${BASE}/sessions${eqQuery(equipment)}`).then(json<ApSession[]>)

export const createSession = (data: CreateApSessionDto): Promise<ApSession> =>
  fetch(`${BASE}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApSession>)

export const deleteSession = (id: number): Promise<void> =>
  fetch(`${BASE}/sessions/${id}`, { method: 'DELETE' }).then(() => undefined)

export const getExposures = (): Promise<ApExposure[]> =>
  fetch(`${BASE}/exposures`).then(json<ApExposure[]>)

export const getFilters = (): Promise<ApFilter[]> =>
  fetch(`${BASE}/filters`).then(json<ApFilter[]>)

export const createFilter = (data: { name: string; aliases: string | null; folder?: string | null }): Promise<ApFilter> =>
  fetch(`${BASE}/filters`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApFilter>)

export const updateFilter = (id: number, data: { name: string; aliases: string | null; folder?: string | null }): Promise<ApFilter> =>
  fetch(`${BASE}/filters/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApFilter>)

export const deleteFilter = (id: number): Promise<void> =>
  fetch(`${BASE}/filters/${id}`, { method: 'DELETE' }).then(() => undefined)

export const getObjectSessions = (sessionId: number): Promise<ApObjectSession[]> =>
  fetch(`${BASE}/object-sessions?session=${sessionId}`).then(json<ApObjectSession[]>)

export const getObjectSessionsForObject = (objectId: number): Promise<ApObjectSession[]> =>
  fetch(`${BASE}/object-sessions?object=${objectId}`).then(json<ApObjectSession[]>)

export const createObjectSession = (data: CreateApObjectSessionDto): Promise<ApObjectSession> =>
  fetch(`${BASE}/object-sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApObjectSession>)

export const updateObjectSession = (id: number, data: Partial<CreateApObjectSessionDto>): Promise<ApObjectSession> =>
  fetch(`${BASE}/object-sessions/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApObjectSession>)

export const deleteObjectSession = (id: number): Promise<void> =>
  fetch(`${BASE}/object-sessions/${id}`, { method: 'DELETE' })
    .then(res => { if (!res.ok) throw new Error(`${res.status} ${res.statusText}`) })

export const checkImported = (names: string[]): Promise<string[]> =>
  fetch(`${BASE}/imported/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names }),
  }).then(json<string[]>)

// `objectSessionId` links the files to the entry they were imported under, so
// deleting it deletes these records. `culled` marks subs the import rejected —
// no file anywhere, kept only so the night can report what it threw away — and
// `exposureId` is what a culled record with no entry takes its time from.
export const recordImported = (names: string[], sessionId: number, objectSessionId: number | null = null, culled = false, exposureId: number | null = null): Promise<void> =>
  fetch(`${BASE}/imported/record`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names, sessionId, objectSessionId, culled, exposureId }),
  }).then(() => undefined)

// Flags existing records as culled rather than deleting them — used when subs
// already in the library are deleted from disk by a quality cull.
export const cullImported = (names: string[]): Promise<{ culled: number }> =>
  fetch(`${BASE}/imported/cull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names }),
  }).then(json<{ culled: number }>)

// Used by the object file sync to attribute records predating the entry link,
// and to move records off entries it is about to merge away.
export const relinkImported = (names: string[], objectSessionId: number): Promise<{ relinked: number }> =>
  fetch(`${BASE}/imported/relink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names, objectSessionId }),
  }).then(json<{ relinked: number }>)

export interface ImportedRecord {
  filename: string
  session_id: number | null
  // null for records predating the link, or in a multi-entry session no sync has
  // attributed yet
  object_session_id: number | null
  // raw PSFSW and FWHM in pixels
  psfsw: number | null
  fwhm: number | null
  // 1 when the sub was culled — no file backs this record, so anything reasoning
  // about the library's files must skip it
  culled: number
}

export const getImportedRecords = (): Promise<ImportedRecord[]> =>
  fetch(`${BASE}/imported`, { cache: 'no-store' }).then(json<ImportedRecord[]>)

export const saveImportedAnalysis = (items: { filename: string; psfsw: number | null; fwhm: number | null }[]): Promise<{ updated: number }> =>
  fetch(`${BASE}/imported/analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  }).then(json<{ updated: number }>)

// Reimport: removes the records and takes their frames off the entries they
// were counted in, so importing the same files again doesn't count them twice.
export interface ReleaseImportedResult { released: number; entriesReduced: number; entriesDeleted: number; unlinked: number }
export const releaseImported = (names: string[]): Promise<ReleaseImportedResult> =>
  fetch(`${BASE}/imported/release`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names }),
  }).then(json<ReleaseImportedResult>)

export const removeImported = (names: string[]): Promise<{ removed: number }> =>
  fetch(`${BASE}/imported/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names }),
  }).then(json<{ removed: number }>)

// ── PSFSW display anchors ──────────────────────────────────────────────────
// The frozen divisor each target+filter's PSFSW is shown against, so the same
// sub reads the same number on every screen and in every session.

// `panel` is '' for a plain object; each mosaic panel has its own scale.
export interface PsfswAnchorRow { object: number; filter: number; panel: string; anchor: number; subs: number; set_at: string }

export const getPsfswAnchors = (): Promise<PsfswAnchorRow[]> =>
  fetch(`${BASE}/psfsw-anchors`).then(json<PsfswAnchorRow[]>)

// `replace` re-baselines an existing anchor; without it the stored one wins and
// comes back unchanged, so two screens racing to establish a scale agree.
export const savePsfswAnchor = (object: number, filter: number, panel: string | null, anchor: number, subs: number, replace = false): Promise<PsfswAnchorRow> =>
  fetch(`${BASE}/psfsw-anchors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ object, filter, panel: panel ?? '', anchor, subs, replace }),
  }).then(json<PsfswAnchorRow>)

export const getPlans = (objectId?: number, equipment?: number | null): Promise<ApPlan[]> => {
  const params = [objectId !== undefined ? `object=${objectId}` : '', equipment != null ? `equipment=${equipment}` : ''].filter(Boolean)
  return fetch(`${BASE}/plans${params.length ? `?${params.join('&')}` : ''}`).then(json<ApPlan[]>)
}

export const createPlan = (data: { object: number; name: string; active: boolean; equipment?: number | null }): Promise<ApPlan> =>
  fetch(`${BASE}/plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApPlan>)

export const updatePlan = (id: number, data: Partial<Omit<ApPlan, 'id' | 'object'>>): Promise<ApPlan> =>
  fetch(`${BASE}/plans/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApPlan>)

export const deletePlan = (id: number): Promise<void> =>
  fetch(`${BASE}/plans/${id}`, { method: 'DELETE' }).then(() => undefined)

export const getPlanDetails = (planId: number): Promise<ApPlanDetail[]> =>
  fetch(`${BASE}/plan-details?plan=${planId}`).then(json<ApPlanDetail[]>)

export const createPlanDetail = (data: { planid: number; filter: number; duration: number }): Promise<ApPlanDetail> =>
  fetch(`${BASE}/plan-details`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApPlanDetail>)

export const updatePlanDetail = (id: number, data: { filter?: number; duration?: number }): Promise<ApPlanDetail> =>
  fetch(`${BASE}/plan-details/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApPlanDetail>)

export const deletePlanDetail = (id: number): Promise<void> =>
  fetch(`${BASE}/plan-details/${id}`, { method: 'DELETE' }).then(() => undefined)

export const setPlanSession = (data: { session: number; planid: number }): Promise<ApPlanSession> =>
  fetch(`${BASE}/plan-sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApPlanSession>)

export const deletePlanSession = (id: number): Promise<void> =>
  fetch(`${BASE}/plan-sessions/${id}`, { method: 'DELETE' }).then(() => undefined)

export const getEquipment = (): Promise<ApEquipment[]> =>
  fetch(`${BASE}/equipment`).then(json<ApEquipment[]>)

export const createEquipment = (data: CreateApEquipmentDto): Promise<ApEquipment> =>
  fetch(`${BASE}/equipment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApEquipment>)

export const updateEquipment = (id: number, data: CreateApEquipmentDto): Promise<ApEquipment> =>
  fetch(`${BASE}/equipment/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json<ApEquipment>)

export const deleteEquipment = (id: number): Promise<void> =>
  fetch(`${BASE}/equipment/${id}`, { method: 'DELETE' }).then(() => undefined)
