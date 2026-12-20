import React, { useState, useEffect, useRef } from 'react'
import { getObjects, getObjectTypes, getObjectFilterStats, getObjectPlanProgress, getPlans, assignToActivePlan, createObject, updateObject, deleteObject, reorderObjects, getFilters, getExposures, getSessions, getImportedRecords, saveImportedAnalysis, getPsfswAnchors, savePsfswAnchor, splitMosaic, type PsfswAnchorRow } from '../api'
import type { ApObject, ApObjectType, ObjectFilterStat, PlanProgressItem, MosaicSplitResult } from '../types'
import { fetchPatterns, fetchDayStartHour } from '../utils/filePattern'
import {
  ensureImagesFolderAccess, listObjectFolderEntries, getObjectFolderFiles, deleteObjectFolderFiles, moveObjectFolderFiles,
  moveImagesFiles, panelFolderMoves, pruneEmptiedFolders, suggestObjectFolder, type FolderEntry, type FileMove,
} from '../utils/imagesFolder'
import MosaicEditor, { PLAIN_MOSAIC, mosaicProblem, type MosaicValue } from '../components/MosaicEditor'
import { scanObjectFiles, applyObjectSync, cullSubset, type SyncScanResult } from '../utils/objectSync'
import { groupRecords, ensureAnchor, toAnchorMap, medianOf, scaleBy, anchorKeyOf, type AnchorMap, type GroupedRecord } from '../utils/psfsw'
import { analyzeFitsFiles } from '../utils/fitsAnalysis'
import type { FitsAnalysis } from '../utils/fits'
import SnrChart, { type SnrPoint } from '../components/SnrChart'
import FileListDialog from '../components/FileListDialog'
import NavIcon from '../components/NavIcons'
import { useEquipment } from '../context/EquipmentContext'
import { useReadOnly } from '../context/ReadOnlyContext'
import PlansPanel from './PlansPanel'
import FilterBadge from '../components/FilterBadge'
import BlinkViewer from '../components/BlinkViewer'
import PositionField from '../components/PositionField'
import ObjectSky from '../components/ObjectSky'
import { fetchLatitude, parsePosition, upcomingNightEvening, DEFAULT_LATITUDE } from '../utils/astro'

const emptyForm = { name: '', typeId: '', position_json: '', comment: '', aliases: '', active: true, folder: '' }

/** What the object form sends on save. */
interface UpdatePayload {
  name: string; type: number; position_json: string; comment: string | null; aliases: string | null
  active: boolean; folder: string | null
  mosaic_rows: number; mosaic_cols: number; mosaic_panels: string[] | null
}

/** One chart's worth of subs in the sync dialog: a filter, or a filter on one mosaic panel. */
interface QualityGroupDef { key: string; filterId: number; panel: string | null; name: string }
const qualityGroupKey = (filterId: number, panel: string | null) => `${filterId}|${panel ?? ''}`
const comparePanels = (a: string | null, b: string | null) =>
  (a ?? '').localeCompare(b ?? '', undefined, { numeric: true })

const fmtDuration = (s: number): string => {
  if (s <= 0) return '—'
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `~${h}h ${m}m` : `~${m}m`
}

const fmtMinsH = (minutes: number): string => `${(minutes / 60).toFixed(1)}h`

// Stand-in for a filter with nothing analyzed yet — never written to.
const NO_RESULTS: Map<string, FitsAnalysis> = new Map()

export default function ObjectsPage() {
  const { activeId } = useEquipment()
  const readOnly = useReadOnly()
  const [objects, setObjects] = useState<ApObject[]>([])
  const [types, setTypes] = useState<ApObjectType[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [mosaic, setMosaic] = useState<MosaicValue>(PLAIN_MOSAIC)
  const [submitting, setSubmitting] = useState(false)
  const [togglingId, setTogglingId] = useState<number | null>(null)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [confirmingId, setConfirmingId] = useState<number | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set())
  const [expandedStats, setExpandedStats] = useState<Map<number, ObjectFilterStat[]>>(new Map())
  // Object id → the filter its breakdown panel is narrowed to; absent shows all.
  const [focusedFilter, setFocusedFilter] = useState<Map<number, string>>(new Map())
  // Object id → the mosaic panel its card is narrowed to; absent shows all panels.
  const [selectedPanel, setSelectedPanel] = useState<Map<number, string>>(new Map())
  const [planProgress, setPlanProgress] = useState<Map<number, PlanProgressItem[]>>(new Map())
  const [loadingIds, setLoadingIds] = useState<Set<number>>(new Set())
  // Plans open as a dialog, so at most one object's plans are shown at a time.
  const [plansForId, setPlansForId] = useState<number | null>(null)
  /** Subs dropped by eye in the sync dialog's blink, culled alongside the limit. */
  const [droppedSubs, setDroppedSubs] = useState<Set<string>>(new Set())
  const [blinkFiles, setBlinkFiles] = useState<{ label: string; files: File[] } | null>(null)
  const [blinkLoading, setBlinkLoading] = useState(false)
  const [activePlanObjectIds, setActivePlanObjectIds] = useState<Set<number>>(new Set())
  const [assigningIds, setAssigningIds] = useState<Set<number>>(new Set())
  const [dragOverId, setDragOverId] = useState<number | null>(null)
  const [syncingId, setSyncingId] = useState<number | null>(null)
  const [syncPreview, setSyncPreview] = useState<{ obj: ApObject; scan: SyncScanResult } | null>(null)
  const [syncApplying, setSyncApplying] = useState(false)
  // A mosaic's layout being removed in the edit form: what the server says will
  // happen, waiting for the user to confirm, then progress and the outcome.
  const [unmosaic, setUnmosaic] = useState<{
    obj: ApObject
    rest: Omit<UpdatePayload, 'mosaic_rows' | 'mosaic_cols' | 'mosaic_panels'>
    plan: MosaicSplitResult
    progress: string | null
    outcome: string[] | null
  } | null>(null)

  // ── sub-quality analysis inside the sync dialog ──────────────
  // Per quality group — a filter, or for a mosaic a filter on one panel: quality
  // scales differ between filters and between star fields, so each gets its own
  // normalization and limit. Keyed by qualityGroupKey().
  const [qualityFilterId, setQualityFilterId] = useState<string | null>(null)
  // Both are measured in one pass. PSFSW: higher is better; FWHM: lower.
  const [qualityMetric, setQualityMetric] = useState<'psfsw' | 'fwhm'>('psfsw')
  // Per group, not per pane, so switching away and back restores that group's
  // own measurements and limit unchanged.
  const [qualityResultsByFilter, setQualityResultsByFilter] = useState<Map<string, Map<string, FitsAnalysis>>>(new Map())
  const [qualityThresholdByFilter, setQualityThresholdByFilter] = useState<Map<string, number>>(new Map())
  // Measured in this dialog — one seeded from saved analysis alone hasn't been,
  // so its button still offers the cheap pass.
  const [qualityMeasuredFilters, setQualityMeasuredFilters] = useState<Set<string>>(new Set())
  const [moving, setMoving] = useState<{ current: number; total: number } | null>(null)
  const [moveMsg, setMoveMsg] = useState<string | null>(null)
  const [qualityPaneOpen, setQualityPaneOpen] = useState(false)
  const [qualityAnalyzing, setQualityAnalyzing] = useState(false)
  const [qualityProgress, setQualityProgress] = useState<{ current: number; total: number } | null>(null)
  const [qualityDeleting, setQualityDeleting] = useState(false)
  const [confirmDeleteSubs, setConfirmDeleteSubs] = useState(false)
  const [showCullList, setShowCullList] = useState(false)
  const [rebaselining, setRebaselining] = useState(false)
  const [confirmRebaseline, setConfirmRebaseline] = useState(false)
  const qualityAbortRef = useRef<AbortController | null>(null)
  // The frozen PSFSW scales, shared with the import panel so a sub reads the same
  // number in both. A ref because commit() must not close over a stale copy; the
  // counter redraws the chart.
  const anchorsRef = useRef<AnchorMap>(new Map())
  const [anchorVersion, setAnchorVersion] = useState(0)
  // The population a pair's anchor is set from. Subs deleted from disk still
  // count: the scale must not move because a bad night was culled.
  const groupedRecordsRef = useRef<Map<string, GroupedRecord[]>>(new Map())

  useEffect(() => () => qualityAbortRef.current?.abort(), [])
  const closeSyncPreview = () => {
    qualityAbortRef.current?.abort()
    setSyncPreview(null)
  }

  // Objects, types, and which objects have an active plan with its progress.
  const loadAll = async () => {
    const [objs, ts, plans] = await Promise.all([getObjects(activeId), getObjectTypes(), getPlans(undefined, activeId)])
    setObjects(objs)
    setTypes(ts)
    const activePlanObjIds = [...new Set(plans.filter(p => p.active).map(p => p.object))]
    setActivePlanObjectIds(new Set(activePlanObjIds))
    const progressResults = await Promise.all(
      activePlanObjIds.map(id => getObjectPlanProgress(id, activeId).catch(() => [] as PlanProgressItem[]))
    )
    const map = new Map<number, PlanProgressItem[]>()
    activePlanObjIds.forEach((id, i) => {
      if (progressResults[i].length > 0) map.set(id, progressResults[i])
    })
    setPlanProgress(map)
  }

  useEffect(() => {
    loadAll()
      .catch(() => setError('Failed to load data'))
      .finally(() => setLoading(false))
    // Rig-specific expanded state doesn't survive a rig change.
    setExpandedIds(new Set()); setExpandedStats(new Map()); setFocusedFilter(new Map()); setSelectedPanel(new Map()); setPlansForId(null)
  }, [activeId])

  // Observer latitude for the sky card; fetchLatitude falls back to the default itself.
  const [latitude, setLatitude] = useState(DEFAULT_LATITUDE)
  useEffect(() => { fetchLatitude().then(setLatitude) }, [])
  const evening = upcomingNightEvening(latitude)

  // A failure here just leaves pairs on a local median until one is established.
  useEffect(() => {
    getPsfswAnchors()
      .then(rows => { anchorsRef.current = toAnchorMap(rows); setAnchorVersion(v => v + 1) })
      .catch(() => {})
  }, [])

  // Separate from the dialog state, so a cull can scan, apply and re-scan.
  const scanObject = async (obj: ApObject): Promise<SyncScanResult> => {
    const scanDir = await ensureImagesFolderAccess()
    if (!scanDir) throw new Error('Images folder not accessible — choose it in Settings and grant access')
    const present = await listObjectFolderEntries(scanDir, obj.folder!)
    const [filters, exposures, patterns, sessions, imported, dayStartHour] = await Promise.all([
      getFilters(), getExposures(), fetchPatterns(), getSessions(), getImportedRecords(), fetchDayStartHour(),
    ])
    // For the quality pane: an anchor is set from the pair's whole record
    // history, wider than the files on disk. Culled subs are left out — a scale
    // set from rejected frames is drawn towards the rejects.
    groupedRecordsRef.current = groupRecords(imported.filter(r => !r.culled), objects, filters, patterns)
    return scanObjectFiles(obj, objects, present, imported, filters, exposures, patterns, sessions, dayStartHour, activeId)
  }

  // Pulls the list's view of one object back in line after its stats changed.
  const refreshObjectStats = async (id: number) => {
    setObjects(await getObjects(activeId))
    if (expandedIds.has(id)) {
      getObjectFilterStats(id, activeId)
        .then(s => setExpandedStats(prev => new Map(prev).set(id, s)))
        .catch(() => {})
    }
    if (activePlanObjectIds.has(id)) {
      getObjectPlanProgress(id, activeId)
        .then(p => setPlanProgress(prev => new Map(prev).set(id, p)))
        .catch(() => {})
    }
  }

  const handleSync = async (obj: ApObject, keepQuality = false) => {
    if (!obj.folder) return
    setSyncingId(obj.id); setError(null); setMoveMsg(null)
    if (!keepQuality) {
      setQualityResultsByFilter(new Map()); setQualityThresholdByFilter(new Map())
      setQualityMeasuredFilters(new Set()); setQualityPaneOpen(false)
      setConfirmDeleteSubs(false); setQualityFilterId(null)
      setDroppedSubs(new Set())
    }
    try {
      setSyncPreview({ obj, scan: await scanObject(obj) })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync scan failed')
    } finally {
      setSyncingId(null)
    }
  }

  /**
   * Moves mosaic subs that sit loose in their filter folder into the panel
   * folder their name says they belong to. Only from this click, and each file
   * is copied and checked before its original goes. Records are keyed by file
   * name, so nothing in the database changes — the rescan just finds them in
   * their new place.
   */
  const handleMoveIntoPanels = async () => {
    const obj = syncPreview?.obj
    const moves = syncPreview?.scan.misplaced ?? []
    if (!obj?.folder || !moves.length) return
    setError(null); setMoveMsg(null)
    try {
      const dir = await ensureImagesFolderAccess()
      if (!dir) throw new Error('Images folder not accessible — choose it in Settings and grant access')
      setMoving({ current: 0, total: moves.length })
      const stats = await moveObjectFolderFiles(dir, obj.folder, moves, (current, total) => setMoving({ current, total }))
      setMoveMsg([
        `Moved ${stats.moved} sub${stats.moved !== 1 ? 's' : ''} into panel folders`,
        stats.conflicts ? `${stats.conflicts} left in place — a file of that name is already in the panel folder` : null,
        stats.failed ? `${stats.failed} failed and were left where they were` : null,
      ].filter(Boolean).join(' · '))
      setSyncPreview({ obj, scan: await scanObject(obj) })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Moving files failed')
    } finally {
      setMoving(null)
    }
  }

  const handleApplySync = async () => {
    if (!syncPreview) return
    setSyncApplying(true); setError(null)
    try {
      const applied = await applyObjectSync(syncPreview.obj, syncPreview.scan, activeId)
      if (applied.failedGroups > 0) {
        setError(`${applied.failedGroups} sync group${applied.failedGroups !== 1 ? 's' : ''} failed to update — their records were kept, run sync again`)
      }
      await refreshObjectStats(syncPreview.obj.id)
      setSyncPreview(null)
    } catch {
      setError('Failed to apply sync — stats may be partially updated, run sync again')
    } finally {
      setSyncApplying(false)
    }
  }

  // ── sub-quality analysis / culling ───────────────────────────
  // `id` is the group key: a filter, split per panel for a mosaic.
  const analyzableFilters: (QualityGroupDef & { id: string })[] = [...new Map(
    (syncPreview?.scan.analyzableFiles ?? []).map(f => {
      const key = qualityGroupKey(f.filterId, f.panel)
      return [key, { key, id: key, filterId: f.filterId, panel: f.panel, name: f.panel ? `${f.filterName} · ${f.panel}` : f.filterName }]
    })
  ).values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || comparePanels(a.panel, b.panel))
  const groupDef = (key: string | null) => analyzableFilters.find(g => g.key === key) ?? null
  const activeQualityFilterId = (qualityFilterId != null && groupDef(qualityFilterId) ? qualityFilterId : null) ?? analyzableFilters[0]?.id ?? null
  const qualityFilterFiles = (syncPreview?.scan.analyzableFiles ?? []).filter(f => qualityGroupKey(f.filterId, f.panel) === activeQualityFilterId)

  const metricValue = (r: FitsAnalysis): number | null => qualityMetric === 'psfsw' ? r.snr : r.fwhm
  // Default limit keeps everything: min for PSFSW (cull below), max for FWHM (cull above).
  const defaultThreshold = (results: Iterable<FitsAnalysis>, metric: 'psfsw' | 'fwhm'): number | null => {
    const vals = [...results].map(r => metric === 'psfsw' ? r.snr : r.fwhm).filter((v): v is number => v != null)
    if (!vals.length) return null
    return metric === 'psfsw' ? Math.min(...vals) : Math.max(...vals)
  }

  // What the pane shows: the active filter's slice of the per-filter state.
  const qualityResults = (activeQualityFilterId != null ? qualityResultsByFilter.get(activeQualityFilterId) : null) ?? NO_RESULTS
  const qualityThreshold = (activeQualityFilterId != null ? qualityThresholdByFilter.get(activeQualityFilterId) : null) ?? null
  const setQualityThreshold = (v: number) => {
    if (activeQualityFilterId != null) setQualityThresholdByFilter(prev => new Map(prev).set(activeQualityFilterId, v))
  }

  /** The pair key a group's frozen scale is stored under. */
  const anchorKeyForGroup = (groupKey: string): string | null => {
    const g = groupDef(groupKey)
    return syncPreview && g ? anchorKeyOf(syncPreview.obj.id, g.filterId, g.panel) : null
  }

  /** The frozen scale this object+filter(+panel)'s PSFSW is shown against, if set. */
  const anchorRowFor = (groupKey: string | null): PsfswAnchorRow | null => {
    void anchorVersion // recompute when a scale is established
    if (groupKey == null) return null
    const key = anchorKeyForGroup(groupKey)
    return key ? anchorsRef.current.get(key) ?? null : null
  }
  const anchorFor = (groupKey: string | null): number | null => anchorRowFor(groupKey)?.anchor ?? null
  const activeAnchor = anchorRowFor(activeQualityFilterId)

  /**
   * Moves this pair's frozen scale onto the median of everything it has now.
   * Only ever from a click: every number ever shown for the pair shifts by the
   * ratio between old scale and new, which is what the frozen anchor exists to
   * prevent. The screen is rescaled by that ratio rather than refetched.
   */
  const handleRebaseline = async () => {
    const group = groupDef(activeQualityFilterId)
    if (!syncPreview || activeQualityFilterId == null || !activeAnchor || !group) return
    const filterId = activeQualityFilterId
    const objectId = syncPreview.obj.id
    const pairKey = anchorKeyOf(objectId, group.filterId, group.panel)
    setRebaselining(true); setError(null)
    try {
      const values = (groupedRecordsRef.current.get(pairKey) ?? [])
        .map(r => r.psfsw).filter((v): v is number => v != null)
      const median = medianOf(values)
      if (median == null) throw new Error('No measured subs to set a scale from')
      const row = await savePsfswAnchor(objectId, group.filterId, group.panel, median, values.filter(v => v > 0).length, true)
      const ratio = activeAnchor.anchor / row.anchor
      anchorsRef.current.set(pairKey, row)
      setAnchorVersion(v => v + 1)
      setQualityResultsByFilter(prev => {
        const results = prev.get(filterId)
        if (!results) return prev
        return new Map(prev).set(filterId, new Map([...results].map(([n, r]) =>
          [n, r.snr != null ? { ...r, snr: Math.round(r.snr * ratio * 1000) / 1000 } : r])))
      })
      // The limit is in displayed units — but only PSFSW's; FWHM is raw px.
      if (qualityMetric === 'psfsw') setQualityThresholdByFilter(prev => {
        const t = prev.get(filterId)
        return t == null ? prev : new Map(prev).set(filterId, t * ratio)
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not re-baseline the scale')
    } finally {
      setRebaselining(false); setConfirmRebaseline(false)
    }
  }

  // Saved analysis on the same scale as a fresh run, so switching filters keeps
  // the chart populated without measuring. An unanchored pair falls back to its
  // own median — the one case where these aren't comparable with other screens.
  const storedResultsFor = (filterId: string): Map<string, FitsAnalysis> => {
    const files = (syncPreview?.scan.analyzableFiles ?? []).filter(f => qualityGroupKey(f.filterId, f.panel) === filterId && f.storedPsfsw != null)
    const divisor = anchorFor(filterId) ?? medianOf(files.map(f => f.storedPsfsw!)) ?? 0
    return new Map(files.map(f => [f.name, {
      fileName: f.name,
      snr: divisor > 0 ? scaleBy(f.storedPsfsw!, divisor) : f.storedPsfsw,
      fwhm: f.storedFwhm,
      dateObs: null, width: null, height: null,
    }]))
  }

  const qualityTimeByName = new Map((syncPreview?.scan.analyzableFiles ?? []).map(f => [f.name, f.time]))
  const measuredPoints: SnrPoint[] = [...qualityResults.values()]
    .filter(r => metricValue(r) != null)
    .map(r => ({ fileName: r.fileName, snr: metricValue(r) as number, time: qualityTimeByName.get(r.fileName) ?? 0 }))
  // Faint markers keep the chart's full width; otherwise every new frame
  // re-spreads every x position and it jitters for the whole pass.
  const pendingPoints: SnrPoint[] = qualityFilterFiles
    .filter(f => !qualityResults.has(f.name))
    .map(f => ({ fileName: f.name, snr: 0, time: f.time, pending: true }))
  const qualityPoints: SnrPoint[] = [...measuredPoints, ...pendingPoints].sort((a, b) => a.time - b.time)
  const qualityUnmeasured = qualityResults.size - measuredPoints.length
  /** Below the limit on score alone — what the chart's line rejects. */
  const belowLimit = (name: string): boolean => {
    if (qualityThreshold == null) return false
    const r = qualityResults.get(name)
    const v = r ? metricValue(r) : null
    if (v == null) return false
    return qualityMetric === 'psfsw' ? v < qualityThreshold : v > qualityThreshold
  }
  // Both are vetoes. Scoped to the filter on screen: that is what delete acts on.
  const cullFiles = [...new Set(
    qualityFilterFiles.map(f => f.name).filter(n => belowLimit(n) || droppedSubs.has(n)),
  )]
  const handDroppedHere = qualityFilterFiles.filter(f => droppedSubs.has(f.name)).length

  const handleQualityFilterChange = (id: string) => {
    setQualityFilterId(id)
    setConfirmDeleteSubs(false)
    // The pane follows rather than collapsing: the arriving filter shows what
    // this dialog measured for it, else its saved analysis.
    if (qualityPaneOpen && !qualityResultsByFilter.has(id)) {
      const seeded = storedResultsFor(id)
      if (seeded.size) {
        setQualityResultsByFilter(prev => new Map(prev).set(id, seeded))
        const t = defaultThreshold(seeded.values(), qualityMetric)
        if (t != null) setQualityThresholdByFilter(prev => new Map(prev).set(id, t))
      }
    }
  }

  const handleQualityMetricChange = (metric: 'psfsw' | 'fwhm') => {
    setQualityMetric(metric)
    // Every filter's limit resets, not just the one on screen: a PSFSW limit is
    // meaningless on an FWHM axis.
    const next = new Map<string, number>()
    for (const [id, results] of qualityResultsByFilter) {
      const t = defaultThreshold(results.values(), metric)
      if (t != null) next.set(id, t)
    }
    setQualityThresholdByFilter(next)
    setConfirmDeleteSubs(false)
  }

  // `force` recomputes everything; otherwise persisted values are used and
  // only files without a saved analysis are measured (and then persisted).
  const handleAnalyzeQuality = async (force: boolean) => {
    if (!syncPreview?.obj.folder) return
    const group = groupDef(activeQualityFilterId)
    if (!qualityFilterFiles.length || activeQualityFilterId == null || !group) return
    // Results are filed under the group the run started on.
    const filterId = activeQualityFilterId
    const pairKey = anchorKeyOf(syncPreview.obj.id, group.filterId, group.panel)
    setQualityAnalyzing(true); setError(null); setConfirmDeleteSubs(false)
    const ctrl = new AbortController()
    qualityAbortRef.current = ctrl
    try {
      const stored: FitsAnalysis[] = force ? [] : qualityFilterFiles
        .filter(f => f.storedPsfsw != null)
        .map(f => ({ fileName: f.name, snr: f.storedPsfsw, fwhm: f.storedFwhm, dateObs: null, width: null, height: null }))
      const storedNames = new Set(stored.map(r => r.fileName))
      const names = qualityFilterFiles.map(f => f.name).filter(n => !storedNames.has(n))

      const raw: FitsAnalysis[] = []

      // Established before anything is drawn, from every record this pair has —
      // not just the subs still on disk — so this dialog and the import chart
      // divide by the same number. Only ever fills a gap.
      const anchoredValues = (groupedRecordsRef.current.get(pairKey) ?? [])
        .map(r => r.psfsw).filter((v): v is number => v != null)
      const seedValues = anchoredValues.length
        ? anchoredValues
        : qualityFilterFiles.map(f => f.storedPsfsw).filter((v): v is number => v != null)
      // Read-only can't freeze a scale; a pair without one is shown against
      // its own median, as it would be anywhere else before its first analysis.
      if (seedValues.length && !readOnly) {
        await ensureAnchor(anchorsRef.current, syncPreview.obj.id, group.filterId, group.panel, seedValues)
        setAnchorVersion(v => v + 1)
      }

      // Called per frame, so the chart fills in live instead of staying blank
      // for a pass over a few hundred subs.
      const commit = () => {
        const all = [...stored, ...raw]
        if (!all.length) return
        // The frozen anchor, or this set's own median for a pair without one.
        const divisor = anchorsRef.current.get(pairKey)?.anchor
          ?? medianOf(all.map(r => r.snr).filter((v): v is number => v != null))
          ?? 0
        const normed = divisor > 0
          ? all.map(r => r.snr != null ? { ...r, snr: scaleBy(r.snr, divisor) } : r)
          : all
        setQualityResultsByFilter(prev => new Map(prev).set(filterId, new Map(normed.map(r => [r.fileName, r]))))
        // Held at "keep everything" until the run finishes; the handle is
        // disabled meanwhile, so this can't fight a drag in progress.
        const t = defaultThreshold(normed, qualityMetric)
        setQualityThresholdByFilter(prev => {
          const next = new Map(prev)
          if (t != null) next.set(filterId, t); else next.delete(filterId)
          return next
        })
        setQualityPaneOpen(true)
      }

      // Saved values are already in hand — show them before decoding anything.
      commit()

      if (names.length) {
        setQualityProgress({ current: 0, total: names.length })
        const dir = await ensureImagesFolderAccess()
        if (!dir) throw new Error('Images folder not accessible — choose it in Settings and grant access')
        const files = await getObjectFolderFiles(dir, syncPreview.obj.folder, names)
        await analyzeFitsFiles(files, (done, _total, result) => {
          raw.push(result)
          setQualityProgress({ current: done, total: files.length })
          commit()
        }, ctrl.signal)

        const fileByName = new Map(qualityFilterFiles.map(f => [f.name, f]))
        const items = raw
          .filter(r => r.snr != null && fileByName.get(r.fileName)?.recordName)
          .map(r => ({ filename: fileByName.get(r.fileName)!.recordName!, psfsw: r.snr, fwhm: r.fwhm }))
        // Read-only measures for the screen only; nothing is saved.
        if (items.length && !readOnly) { try { await saveImportedAnalysis(items) } catch {} }
      }

      // Marking it measured makes the button offer a re-measure next time.
      commit()
      if (stored.length || raw.length) setQualityMeasuredFilters(prev => new Set(prev).add(filterId))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Quality analysis failed')
    } finally {
      qualityAbortRef.current = null
      setQualityAnalyzing(false); setQualityProgress(null)
    }
  }

  const handleDeleteBelowLimit = async () => {
    if (!syncPreview?.obj.folder || !cullFiles.length) return
    setQualityDeleting(true); setError(null)
    try {
      const dir = await ensureImagesFolderAccess()
      if (!dir) throw new Error('Images folder not accessible — choose it in Settings and grant access')
      const stats = await deleteObjectFolderFiles(dir, syncPreview.obj.folder, cullFiles)
      if (stats.failed > 0) setError(`${stats.failed} file${stats.failed !== 1 ? 's' : ''} could not be deleted`)
      // Gone now; still flagged, they would re-count against the next cull total.
      setDroppedSubs(prev => {
        const next = new Set(prev)
        for (const n of cullFiles) next.delete(n)
        return next
      })
      const filterId = activeQualityFilterId
      if (filterId != null) setQualityResultsByFilter(prev => {
        const results = prev.get(filterId)
        if (!results) return prev
        const m = new Map(results)
        for (const n of cullFiles) m.delete(n)
        return new Map(prev).set(filterId, m)
      })
      setConfirmDeleteSubs(false)

      // The subs are off disk but the DB still counts them, so apply just the
      // slots they belonged to. Everything else the scan found stays pending for
      // the Apply button — the user's call, not a side effect of deleting.
      const obj = syncPreview.obj
      setSyncingId(obj.id)
      try {
        const scan = await scanObject(obj)
        const cull = cullSubset(scan, cullFiles)
        if (cull.changes.length > 0 || cull.unadjustable.length > 0) {
          // Cull mode flags the records rather than deleting them, so the night
          // keeps the count in the calendar.
          const applied = await applyObjectSync(obj, cull, activeId, true)
          if (applied.failedGroups > 0) {
            setError(`${applied.failedGroups} session entr${applied.failedGroups !== 1 ? 'ies' : 'y'} could not be updated for the deleted subs — run sync again`)
          }
          await refreshObjectStats(obj.id)
          setSyncPreview({ obj, scan: await scanObject(obj) })
        } else {
          // Nothing of the cull was registered — the scan in hand is current.
          setSyncPreview({ obj, scan })
        }
      } finally {
        setSyncingId(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Deleting files failed')
    } finally {
      setQualityDeleting(false)
    }
  }

  /**
   * Blinks the selected filter's subs — the same set the limit and delete button
   * act on. Permission is requested here, not in the viewer: a re-prompt needs
   * the click's transient activation, gone by the time a mount effect runs.
   */
  const handleBlink = async () => {
    const obj = syncPreview?.obj
    if (!obj?.folder || !qualityFilterFiles.length) return
    setError(null); setBlinkLoading(true)
    try {
      const dir = await ensureImagesFolderAccess()
      if (!dir) throw new Error('Images folder is not accessible — choose it in Settings and grant access')
      const names = qualityFilterFiles.map(f => f.name)
      const files = await getObjectFolderFiles(dir, obj.folder, names)
      if (!files.length) throw new Error('None of these subs could be read from the images folder')
      // The folder walk returns tree order; capture order is what makes drift
      // and cloud visible.
      const timeOf = new Map(qualityFilterFiles.map(f => [f.name, f.time]))
      files.sort((a, b) => (timeOf.get(a.name) ?? 0) - (timeOf.get(b.name) ?? 0))
      const label = analyzableFilters.find(f => f.id === activeQualityFilterId)?.name ?? 'subs'
      setBlinkFiles({ label: `${obj.name} · ${label}`, files })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the images folder')
    } finally {
      setBlinkLoading(false)
    }
  }

  const handleAssignAll = async (objectId: number) => {
    setAssigningIds(prev => new Set(prev).add(objectId))
    try {
      await assignToActivePlan(objectId, activeId)
      await refreshObjectStats(objectId)
    } catch {
      setError('Failed to assign sessions to plan')
    } finally {
      setAssigningIds(prev => { const s = new Set(prev); s.delete(objectId); return s })
    }
  }

  const typeMap = new Map(types.map(t => [t.id, t.name]))

  // Active first; the stable sort keeps each group in its drag-reorder order.
  // The combined list stays the basis for drag-and-drop, which reorders across
  // the whole set — the slices are only how it renders.
  const displayObjects = [...objects].sort((a, b) => Number(b.active) - Number(a.active))
  const activeObjects = displayObjects.filter(o => o.active)
  const pausedObjects = displayObjects.filter(o => !o.active)

  const handleDragStart = (e: React.DragEvent, id: number) => {
    e.dataTransfer.setData('text/plain', String(id))
    e.dataTransfer.effectAllowed = 'move'

    const card = (e.currentTarget as HTMLElement).closest('.obj-card')
    if (card) {
      const rect = card.getBoundingClientRect()
      const ghost = card.cloneNode(true) as HTMLElement
      ghost.style.cssText = `position:absolute;top:-9999px;left:-9999px;width:${rect.width}px;opacity:0.95;`
      document.body.appendChild(ghost)
      e.dataTransfer.setDragImage(ghost, e.clientX - rect.left, e.clientY - rect.top)
      setTimeout(() => document.body.removeChild(ghost), 0)
    }
  }

  const handleDragOver = (e: React.DragEvent, id: number) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverId(id)
  }

  const handleDrop = async (e: React.DragEvent, targetId: number) => {
    e.preventDefault()
    setDragOverId(null)
    const sourceId = Number(e.dataTransfer.getData('text/plain'))
    if (!sourceId || sourceId === targetId) return
    const newOrder = [...displayObjects]
    const sourceIdx = newOrder.findIndex(o => o.id === sourceId)
    const targetIdx = newOrder.findIndex(o => o.id === targetId)
    if (sourceIdx === -1 || targetIdx === -1) return
    const [removed] = newOrder.splice(sourceIdx, 1)
    const newTargetIdx = newOrder.findIndex(o => o.id === targetId)
    const insertAt = sourceIdx < targetIdx ? newTargetIdx + 1 : newTargetIdx
    newOrder.splice(insertAt, 0, removed)
    setObjects(newOrder)
    try {
      await reorderObjects(newOrder.map(o => o.id))
    } catch {
      setError('Failed to reorder objects')
      try { setObjects(await getObjects(activeId)) } catch {}
    }
  }

  const openAdd = () => {
    setEditingId(null); setForm(emptyForm); setMosaic(PLAIN_MOSAIC); setShowForm(true); setError(null)
  }

  const openEdit = (obj: ApObject) => {
    setEditingId(obj.id)
    setForm({ name: obj.name, typeId: String(obj.type), position_json: obj.position_json === '{}' ? '' : obj.position_json, comment: obj.comment ?? '', aliases: obj.aliases ?? '', active: obj.active, folder: obj.folder ?? '' })
    setMosaic({ rows: obj.mosaic_rows, cols: obj.mosaic_cols, panels: obj.mosaic_panels })
    setShowForm(true); setConfirmingId(null); setError(null)
  }

  const handleCancel = () => { setShowForm(false); setEditingId(null); setForm(emptyForm); setError(null) }

  const handleSubmit = async (e: { preventDefault(): void }) => {
    e.preventDefault()
    setSubmitting(true); setError(null)
    const problem = mosaicProblem(mosaic)
    if (problem) { setError(problem); setSubmitting(false); return }
    const payload: UpdatePayload = {
      name: form.name.trim(), type: Number(form.typeId), position_json: form.position_json.trim(),
      comment: form.comment.trim() || null, aliases: form.aliases.trim() || null, active: form.active, folder: form.folder.trim() || null,
      mosaic_rows: mosaic.rows, mosaic_cols: mosaic.cols, mosaic_panels: mosaic.panels?.map(p => p.trim()) ?? null,
    }
    // Removing a mosaic splits it per shot panel and moves files — never as a
    // side effect of Save: work out what would happen and ask first.
    const before = editingId !== null ? objects.find(o => o.id === editingId) : undefined
    if (before?.mosaic_panels && mosaic.rows * mosaic.cols === 1) {
      try {
        const plan = await splitMosaic(before.id, { dryRun: true, name: payload.name, folder: payload.folder, aliases: payload.aliases })
        const { mosaic_rows: _r, mosaic_cols: _c, mosaic_panels: _p, ...rest } = payload
        setUnmosaic({ obj: before, rest, plan, progress: null, outcome: null })
      } catch (err) {
        setError(`Failed to update object — ${err instanceof Error ? err.message : 'could not plan the mosaic removal'}`)
      } finally {
        setSubmitting(false)
      }
      return
    }
    try {
      if (editingId !== null) {
        const updated = await updateObject(editingId, payload)
        setObjects(prev => prev.map(o => o.id === editingId ? updated : o))
      } else {
        const created = await createObject(payload)
        setObjects(prev => [...prev, created])
      }
      setForm(emptyForm); setEditingId(null); setShowForm(false)
      // Panel renames move entries server-side; the card's numbers follow.
      if (editingId !== null) refreshObjectStats(editingId).catch(() => {})
    } catch (err) {
      const base = editingId !== null ? 'Failed to update object' : 'Failed to create object'
      setError(err instanceof Error && !/^\d{3} /.test(err.message) ? `${base} — ${err.message}` : base)
    } finally {
      setSubmitting(false)
    }
  }

  /**
   * Runs a confirmed mosaic removal: the database first, in one transaction on
   * the server, then the files, each copied and verified before its original
   * goes. Folder access is checked before anything changes, so a refusal
   * leaves the object exactly as it was.
   */
  const handleConfirmUnmosaic = async () => {
    if (!unmosaic) return
    const { obj, rest, plan } = unmosaic
    const oldFolder = obj.folder
    setError(null)
    setUnmosaic(u => u && { ...u, progress: 'Preparing…' })
    try {
      let dir: FileSystemDirectoryHandle | null = null
      let entries: FolderEntry[] = []
      if (plan.mode !== 'plain' && oldFolder) {
        dir = await ensureImagesFolderAccess()
        if (!dir) throw new Error('Images folder not accessible — choose it in Settings and grant access. Nothing was changed.')
        entries = await listObjectFolderEntries(dir, oldFolder)
      }

      // The form's other fields, then the split; the split itself renames.
      setUnmosaic(u => u && { ...u, progress: 'Updating the database…' })
      await updateObject(obj.id, rest)
      const result = await splitMosaic(obj.id, { dryRun: false, name: rest.name, folder: rest.folder, aliases: rest.aliases })

      const moves: FileMove[] = []
      if (dir && oldFolder)
        for (const part of result.parts)
          if (part.folder) moves.push(...panelFolderMoves(entries, oldFolder, part.panel, part.folder))
      let stats = { moved: 0, conflicts: 0, failed: 0 }
      if (dir && moves.length) {
        stats = await moveImagesFiles(dir, moves, (current, total) =>
          setUnmosaic(u => u && { ...u, progress: `Moving files… ${current} / ${total}` }))
        // The old folder goes too once empty, unless the object still lives there.
        const norm = (f: string | null) => (f ?? '').split(/[\\/]/).map(s => s.trim().toLowerCase()).filter(Boolean).join('/')
        const originalFolder = result.mode === 'split' && !result.keepsOriginal ? result.parts[0].folder : rest.folder
        await pruneEmptiedFolders(dir, oldFolder!, moves, norm(originalFolder) !== norm(oldFolder))
      }
      // Panels with files but no recorded subs aren't part of any split: their
      // folders are left where they are, for the user to deal with.
      const moved = new Set(result.parts.map(p => p.panel.toLowerCase()))
      const leftBehind = entries.filter(e => e.dir.some((s, i) => i >= 1 && obj.mosaic_panels!.some(p => p.toLowerCase() === s.toLowerCase() && !moved.has(s.toLowerCase())))).length

      const lines: string[] = []
      if (result.mode === 'plain') lines.push(`${rest.name} is no longer a mosaic. No panel had recorded subs, so no files were moved.`)
      else if (result.mode === 'flatten') lines.push(`${rest.name} is no longer a mosaic. Panel ${result.parts[0].panel} was the only one with recorded subs; its files were moved out of the panel folder.`)
      else lines.push(`Split into ${result.parts.map(p => p.name).join(', ')}.`)
      if (dir) {
        lines.push(`Moved ${stats.moved} file${stats.moved !== 1 ? 's' : ''}.`)
        if (stats.conflicts) lines.push(`${stats.conflicts} left in place: a file of that name is already at the destination.`)
        if (stats.failed) lines.push(`${stats.failed} could not be moved and were left where they were.`)
        if (leftBehind) lines.push(`${leftBehind} file${leftBehind !== 1 ? 's' : ''} in panel folders with no recorded subs were left where they are.`)
      } else if (plan.mode !== 'plain') {
        lines.push('The object has no folder set, so no files were moved.')
      }
      setUnmosaic(u => u && { ...u, progress: null, outcome: lines })
      await loadAll().catch(() => {})
    } catch (err) {
      setUnmosaic(u => u && { ...u, progress: null })
      setError(err instanceof Error && !/^\d{3} /.test(err.message) ? err.message : 'Removing the mosaic failed')
      await loadAll().catch(() => {})
    }
  }

  const closeUnmosaic = () => {
    const finished = unmosaic?.outcome != null
    setUnmosaic(null)
    if (finished) { setShowForm(false); setEditingId(null); setForm(emptyForm); setMosaic(PLAIN_MOSAIC) }
  }

  const handleToggleActive = async (obj: ApObject) => {
    setTogglingId(obj.id)
    try {
      const updated = await updateObject(obj.id, { active: !obj.active })
      setObjects(prev => prev.map(o => o.id === obj.id ? updated : o))
    } catch {
      setError('Failed to update object')
    } finally {
      setTogglingId(null)
    }
  }

  const handleDelete = async (id: number) => {
    setDeletingId(id)
    try {
      await deleteObject(id)
      setObjects(prev => prev.filter(o => o.id !== id))
      setConfirmingId(null)
      if (editingId === id) handleCancel()
      if (expandedIds.has(id)) {
        setExpandedIds(prev => { const s = new Set(prev); s.delete(id); return s })
        setExpandedStats(prev => { const m = new Map(prev); m.delete(id); return m })
      }
    } catch {
      setError('Failed to delete object')
    } finally {
      setDeletingId(null)
    }
  }

  const loadFilterStats = (obj: ApObject) => {
    setLoadingIds(prev => new Set(prev).add(obj.id))
    getObjectFilterStats(obj.id, activeId)
      .then(s => setExpandedStats(prev => new Map(prev).set(obj.id, s)))
      .catch(() => {})
      .finally(() => setLoadingIds(prev => { const s = new Set(prev); s.delete(obj.id); return s }))
  }

  const collapseObject = (id: number) => {
    setExpandedIds(prev => { const s = new Set(prev); s.delete(id); return s })
    setExpandedStats(prev => { const m = new Map(prev); m.delete(id); return m })
    setFocusedFilter(prev => { const m = new Map(prev); m.delete(id); return m })
  }

  const handleToggleExpand = (obj: ApObject) => {
    if (obj.total_seconds <= 0) return
    if (expandedIds.has(obj.id)) {
      // Open on a single filter → widen to the full breakdown rather than close;
      // a second click then closes it.
      if (focusedFilter.has(obj.id)) {
        setFocusedFilter(prev => { const m = new Map(prev); m.delete(obj.id); return m })
        return
      }
      collapseObject(obj.id)
      return
    }
    setExpandedIds(prev => new Set(prev).add(obj.id))
    loadFilterStats(obj)
  }

  /** Same panel as Integrated, narrowed to the filter whose row was clicked. */
  const handleToggleFilter = (obj: ApObject, filterName: string) => {
    if (obj.total_seconds <= 0) return
    if (expandedIds.has(obj.id) && focusedFilter.get(obj.id) === filterName) {
      collapseObject(obj.id)
      return
    }
    setFocusedFilter(prev => new Map(prev).set(obj.id, filterName))
    if (!expandedIds.has(obj.id)) {
      setExpandedIds(prev => new Set(prev).add(obj.id))
      loadFilterStats(obj)
    }
  }

  const set = (field: keyof Omit<typeof emptyForm, 'active'>) => (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>
  ) => setForm(f => ({ ...f, [field]: e.target.value }))

  /** Narrows the card to one mosaic panel, or back to all of them. */
  const togglePanel = (obj: ApObject, panel: string) => {
    const selecting = selectedPanel.get(obj.id) !== panel
    setSelectedPanel(prev => {
      const m = new Map(prev)
      if (selecting) m.set(obj.id, panel); else m.delete(obj.id)
      return m
    })
    // With no plan there are no filter bars to narrow, so the panel's numbers
    // come from the breakdown.
    if (selecting && !(planProgress.get(obj.id)?.length) && obj.total_seconds > 0 && !expandedIds.has(obj.id)) {
      setExpandedIds(prev => new Set(prev).add(obj.id))
      loadFilterStats(obj)
    }
  }

  /**
   * The mosaic laid out as it is shot, one cell per panel. With a plan each cell
   * fills towards it, every filter counted up to its per-panel target, and the
   * panel furthest behind is outlined — evening out a mosaic is the point.
   * Clicking a cell narrows the card's numbers to that panel.
   */
  const renderMosaicGrid = (obj: ApObject, progress: PlanProgressItem[] | undefined) => {
    const panels = obj.mosaic_panels!
    const selected = selectedPanel.get(obj.id) ?? null
    const plan = progress && progress.length > 0 ? progress : null
    const totalTarget = plan ? plan.reduce((n, p) => n + p.target_minutes, 0) : 0
    const capturedOn = (p: PlanProgressItem, name: string) => (p.panels?.find(x => x.panel === name)?.captured_seconds ?? 0) / 60
    const pcts = panels.map(name => plan && totalTarget > 0
      ? Math.min(100, Math.round(plan.reduce((n, p) => n + Math.min(p.target_minutes, capturedOn(p, name)), 0) / totalTarget * 100))
      : null)
    const known = pcts.filter((v): v is number => v != null)
    const lowest = known.length ? Math.min(...known) : 0, highest = known.length ? Math.max(...known) : 0
    // Plan time that landed on no current panel: no suffix, or a suffix from
    // before the grid was resized.
    const current = new Set(panels)
    const straySeconds = (plan ?? []).reduce((n, p) =>
      n + (p.panels ?? []).filter(x => x.panel == null || !current.has(x.panel)).reduce((m, x) => m + x.captured_seconds, 0), 0)
    return (
      <div className="obj-card__mosaic">
        <div className="obj-card__mosaic-grid" style={{ gridTemplateColumns: `repeat(${obj.mosaic_cols}, auto)` }}
          role="group" aria-label={`Mosaic ${obj.mosaic_cols}×${obj.mosaic_rows} — click a panel to see its integration`}>
          {panels.map((name, i) => {
            const pct = pcts[i]
            const behind = pct != null && highest - lowest >= 10 && pct === lowest
            const tip = [
              pct != null ? `Panel ${name}: ${pct}% of plan` : `Panel ${name}`,
              ...(plan ?? []).map(p => `${p.filter_name ?? 'Filter'}: ${fmtMinsH(capturedOn(p, name))} / ${fmtMinsH(p.target_minutes)}`),
              selected === name ? 'Click to show all panels' : 'Click to show this panel',
            ].join('\n')
            return (
              <button key={i} type="button" title={tip} aria-pressed={selected === name}
                onClick={() => togglePanel(obj, name)}
                className={[
                  'mosaic-cell',
                  pct != null && pct >= 100 ? 'mosaic-cell--done' : '',
                  behind ? 'mosaic-cell--behind' : '',
                  selected === name ? 'mosaic-cell--selected' : '',
                ].filter(Boolean).join(' ')}>
                <span className="mosaic-cell__name">{name}</span>
                {pct != null && <span className="mosaic-cell__fill" style={{ width: `${pct}%` }} />}
              </button>
            )
          })}
        </div>
        {straySeconds > 0 && (
          <span className="cell-muted obj-card__mosaic-stray"
            title="Entries whose target carried no recognised panel suffix, or a suffix the grid no longer has. A sync re-reads the panel from each file name.">
            +{fmtDuration(straySeconds).replace('~', '')} no panel
          </span>
        )}
      </div>
    )
  }

  // Shared by the active and paused groups so the two lists cannot drift apart.
  const renderObject = (obj: ApObject) => {
    const progress = planProgress.get(obj.id)
    // The panel the card is narrowed to; only meaningful on a current mosaic.
    const panelSel = obj.mosaic_panels && selectedPanel.get(obj.id) && obj.mosaic_panels.includes(selectedPanel.get(obj.id)!)
      ? selectedPanel.get(obj.id)! : null
    const typeName = typeMap.get(obj.type) ?? String(obj.type)
    const aliases = (obj.aliases ?? '').split(';').map(a => a.trim()).filter(Boolean)
    const position = parsePosition(obj.position_json)
    const expanded = expandedIds.has(obj.id)
    return (
      <div
        key={obj.id}
        className={[
          'obj-entry',
          obj.active ? '' : 'obj-entry--inactive',
          editingId === obj.id ? 'obj-entry--editing' : '',
          dragOverId === obj.id ? 'obj-entry--drag-over' : '',
        ].filter(Boolean).join(' ')}
        onDragOver={e => handleDragOver(e, obj.id)}
        onDragLeave={() => setDragOverId(null)}
        onDrop={e => handleDrop(e, obj.id)}
      >
                <div className="obj-card">
                  <div className="obj-card__head">
                    {!readOnly && (
                      <div
                        className="obj-card__grip"
                        draggable
                        onDragStart={e => handleDragStart(e, obj.id)}
                        title="Drag to reorder"
                      >{Array.from({ length: 6 }).map((_, i) => <span key={i} className="obj-card__grip-dot" />)}</div>
                    )}

                    <div className="obj-card__id">
                      <div className="obj-card__name">{obj.name}</div>
                      <div className="obj-card__meta">
                        <span className="type-badge">{typeName}</span>
                        {aliases.length > 0 && <span className="obj-card__aliases">{aliases.join(' · ')}</span>}
                      </div>
                    </div>

                    <div className="obj-card__head-actions">
                      {position && <ObjectSky position={position} latitude={latitude} evening={evening} />}
                      <button
                        className={`state-chip ${obj.active ? 'state-chip--on' : 'state-chip--off'}`}
                        onClick={() => handleToggleActive(obj)}
                        disabled={readOnly || togglingId === obj.id}
                        title={readOnly ? (obj.active ? 'Active' : 'Paused') : obj.active ? 'Active — click to pause' : 'Paused — click to activate'}
                      >
                        <span className="state-chip__dot" />
                        {obj.active ? 'Active' : 'Paused'}
                      </button>
                    </div>
                  </div>

                  <button
                    className={`obj-card__total ${obj.total_seconds > 0 ? 'obj-card__total--clickable' : ''}`}
                    onClick={() => handleToggleExpand(obj)}
                    disabled={obj.total_seconds <= 0}
                    title={obj.total_seconds > 0 ? 'Show breakdown by filter' : 'Nothing captured yet'}
                  >
                    <span className="obj-card__total-label">Integrated</span>
                    <span className="obj-card__total-value">
                      {fmtDuration(Number(obj.total_seconds))}
                      {obj.total_seconds > 0 && <span className="expand-caret">{expanded ? ' ▾' : ' ▸'}</span>}
                    </span>
                  </button>

                  {progress && progress.length > 0 && (
                    <div className="obj-card__progress">
                      {panelSel && (
                        <div className="obj-card__panel-caption">
                          <span>Panel <strong>{panelSel}</strong> · target per panel</span>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => togglePanel(obj, panelSel)}>All panels</button>
                        </div>
                      )}
                      {progress.map(p => {
                        // One panel selected: its own time against the per-panel
                        // target. Otherwise the whole object — and for a mosaic
                        // each panel counts up to its target only, so a panel shot
                        // twice over can't make up for one never started.
                        const panels = obj.mosaic_panels
                        const onPanel = panelSel ? p.panels?.find(x => x.panel === panelSel) : undefined
                        const capturedSeconds = panelSel ? onPanel?.captured_seconds ?? 0 : p.captured_seconds
                        const frames = panelSel ? onPanel?.total_frames ?? 0 : p.total_frames
                        const capturedMins = capturedSeconds / 60
                        const targetMins = panels && !panelSel ? p.target_minutes * panels.length : p.target_minutes
                        const creditedMins = panels && !panelSel
                          ? panels.reduce((n, name) => n + Math.min(p.target_minutes, (p.panels?.find(x => x.panel === name)?.captured_seconds ?? 0) / 60), 0)
                          : capturedMins
                        const pct = targetMins > 0 ? Math.min(100, Math.round(creditedMins / targetMins * 100)) : 0
                        const avgExp = frames > 0 ? Math.round(capturedSeconds / frames) : null
                        const frameText = frames > 0
                          ? `${frames} frame${frames !== 1 ? 's' : ''}${avgExp !== null ? ` × ${avgExp}s` : ''}`
                          : null
                        const panelText = panels && !panelSel
                          ? `${fmtMinsH(p.target_minutes)} per panel\n` + panels.map(name =>
                              `${name}: ${fmtMinsH((p.panels?.find(x => x.panel === name)?.captured_seconds ?? 0) / 60)}`).join('\n')
                          : null
                        const tooltip = [frameText, panelText].filter(Boolean).join('\n') || undefined
                        const rowOpen = expanded && focusedFilter.get(obj.id) === (p.filter_name ?? '')
                        // Not `disabled` when there's nothing to show — a disabled
                        // button drops its tooltip, which carries the frame count.
                        const rowClickable = obj.total_seconds > 0
                        return (
                          <button
                            key={p.filter_id}
                            className={[
                              'plan-progress-item',
                              rowClickable ? 'plan-progress-item--clickable' : '',
                              rowOpen ? 'plan-progress-item--open' : '',
                            ].filter(Boolean).join(' ')}
                            title={tooltip}
                            aria-expanded={rowClickable ? rowOpen : undefined}
                            onClick={() => handleToggleFilter(obj, p.filter_name ?? '')}
                          >
                            <FilterBadge name={p.filter_name} />
                            <div className="plan-progress-bar">
                              <div className="plan-progress-fill" style={{ width: `${pct}%` }} />
                            </div>
                            <span className="cell-time">{fmtMinsH(capturedMins)} / {fmtMinsH(targetMins)}</span>
                            <span className="plan-progress-pct">{pct}%</span>
                          </button>
                        )
                      })}
                    </div>
                  )}

                  <div className="obj-card__footer">
                  {obj.mosaic_panels && renderMosaicGrid(obj, progress)}
                  <div className="obj-card__actions">
                    <button className="btn-icon btn-contents" onClick={() => setPlansForId(obj.id)} title="Plans">☰</button>
                    {!readOnly && activePlanObjectIds.has(obj.id) && (
                      <button
                        className={`btn-icon btn-assign${obj.unassigned_seconds > 0 ? ' btn-assign--pending' : ''}`}
                        onClick={() => handleAssignAll(obj.id)}
                        disabled={assigningIds.has(obj.id)}
                        title={obj.unassigned_seconds > 0
                          ? `${fmtDuration(obj.unassigned_seconds)} captured but not on any plan — counted in Integrated, missing from the filter bars. Click to assign to the active plan.`
                          : 'Assign all unassigned sessions to active plan'}
                      >
                        {assigningIds.has(obj.id) ? '…' : '⬆'}
                        {obj.unassigned_seconds > 0 && !assigningIds.has(obj.id) && <span className="btn-assign__badge" aria-label="unassigned time" />}
                      </button>
                    )}
                    {obj.folder && (
                      <button className="btn-icon btn-sync" onClick={() => handleSync(obj)} disabled={syncingId !== null}
                        title={readOnly ? 'View subs in the object folder — quality and blink' : 'Sync stats with files present in the object folder'}>
                        {syncingId === obj.id ? '…' : '⟳'}
                      </button>
                    )}
                    {!readOnly && <button className="btn-icon btn-edit" onClick={() => openEdit(obj)} title="Edit">✎</button>}
                    {!readOnly && <button className="btn-icon btn-danger" onClick={() => setConfirmingId(obj.id)} title="Delete">✕</button>}
                  </div>
                  </div>
                </div>

                {expanded && (() => {
                  // The stats carry no filter id, so the focused filter is
                  // matched by name — both sides come from the filters table.
                  const focus = focusedFilter.get(obj.id)
                  const all = expandedStats.get(obj.id) ?? []
                  // Narrowed to a mosaic panel: each filter's time on that panel.
                  const panelSecondsOf = (s: ObjectFilterStat) => s.panels?.find(x => x.panel === panelSel)?.total_seconds ?? 0
                  const shown = (focus == null ? all : all.filter(s => (s.filter_name ?? '') === focus))
                    .filter(s => !panelSel || panelSecondsOf(s) > 0)
                  const heading = [focus ?? 'by filter', panelSel ? `panel ${panelSel}` : null].filter(Boolean).join(' · ')
                  return (
                  <div className="filter-stats-panel">
                    <span className="filter-stats-panel__title">{obj.name} — {heading}</span>
                    {loadingIds.has(obj.id) ? (
                      <span className="cell-muted">Loading…</span>
                    ) : shown.length === 0 ? (
                      <span className="cell-muted">{panelSel ? 'Nothing captured on this panel yet' : focus ? 'Nothing captured with this filter yet' : 'No data'}</span>
                    ) : (
                      <div className="filter-stats-list">
                        {shown.map((s, i) => (
                          <div key={i} className="filter-stat-item">
                            <FilterBadge name={s.filter_name} />
                            <span className="cell-time">{fmtDuration(panelSel ? panelSecondsOf(s) : Number(s.total_seconds))}</span>
                            {!panelSel && (s.exposures?.length ?? 0) > 0 && (
                              <span className="cell-muted" style={{ fontSize: '0.8rem' }}>
                                {s.exposures!.map(e => `${e.frames} × ${e.duration}s`).join(' · ')}
                              </span>
                            )}
                            {obj.mosaic_panels && !panelSel && (s.panels?.length ?? 0) > 0 && (
                              <span className="cell-muted" style={{ fontSize: '0.8rem' }}>
                                {[...s.panels!].sort((a, b) => comparePanels(a.panel, b.panel))
                                  .map(x => `${x.panel ?? 'no panel'}: ${fmtDuration(x.total_seconds)}`).join(' · ')}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  )
                })()}

              </div>
    )
  }

  return (
    <div className="objects-page">
      <div className="page-header">
        <h2><NavIcon name="objects" className="page-header__icon" />Objects</h2>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          {expandedIds.size > 0 && (
            <button className="btn btn-ghost" onClick={() => { setExpandedIds(new Set()); setExpandedStats(new Map()); setFocusedFilter(new Map()) }}>Collapse all</button>
          )}
          {!readOnly && <button className="btn btn-primary" onClick={openAdd}>+ Add Object</button>}
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}

      {loading ? (
        <p className="state-msg">Loading…</p>
      ) : objects.length === 0 ? (
        <p className="state-msg">No objects yet — add one above.</p>
      ) : (
        <>
          {activeObjects.length > 0 && (
            <div className="obj-list">{activeObjects.map(renderObject)}</div>
          )}

          {pausedObjects.length > 0 && (
            <section className="obj-group">
              <h3 className="obj-group__title">
                Paused <span className="obj-group__count">{pausedObjects.length}</span>
              </h3>
              <div className="obj-list">{pausedObjects.map(renderObject)}</div>
            </section>
          )}
        </>
      )}
      {blinkFiles && (
        <BlinkViewer
          title={blinkFiles.label}
          files={blinkFiles.files}
          scope={blinkFiles.label}
          dropped={droppedSubs}
          belowLine={belowLimit}
          onToggleDrop={name => setDroppedSubs(prev => {
            const next = new Set(prev)
            next.has(name) ? next.delete(name) : next.add(name)
            return next
          })}
          onClose={() => setBlinkFiles(null)}
        />
      )}

      {/* Add and edit share one dialog — same fields, same submit handler. */}
      {showForm && (
        <div className="modal-backdrop">
          <div className="modal-dialog modal-dialog--form">
            <div className="modal-dialog__header">
              <span className="modal-dialog__title">{editingId !== null ? 'Edit object' : 'New object'}</span>
              <button className="btn btn-ghost" onClick={handleCancel}>✕</button>
            </div>
            {error && <div className="error-banner">{error}</div>}
            <form onSubmit={handleSubmit}>
              <div className="form-grid">
                <div className="form-field">
                  <label htmlFor="obj-name">Name</label>
                  <input id="obj-name" value={form.name} required placeholder="e.g. Andromeda Galaxy" autoFocus
                    onChange={e => {
                      const name = e.target.value
                      // A new object's folder follows its name until typed over.
                      // An existing one's never does: its files are already there.
                      setForm(f => ({
                        ...f, name,
                        folder: editingId === null && (f.folder === '' || f.folder === suggestObjectFolder(f.name))
                          ? suggestObjectFolder(name) : f.folder,
                      }))
                    }} />
                </div>
                <div className="form-field">
                  <label htmlFor="obj-type">Type</label>
                  <select id="obj-type" value={form.typeId} onChange={set('typeId')} required>
                    <option value="">Select type…</option>
                    {types.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </div>
                <div className="form-field form-field--full">
                  <label htmlFor="obj-position">Position (optional)</label>
                  <PositionField id="obj-position" value={form.position_json}
                    onChange={v => setForm(f => ({ ...f, position_json: v }))}
                    objectName={form.name} aliases={form.aliases} />
                </div>
                <div className="form-field">
                  <label htmlFor="obj-aliases">Aliases</label>
                  <input id="obj-aliases" value={form.aliases} onChange={set('aliases')} placeholder="e.g. M31; NGC 224" />
                </div>
                <div className="form-field form-field--check">
                  <label className="check-label">
                    <input type="checkbox" checked={form.active} onChange={e => setForm(f => ({ ...f, active: e.target.checked }))} />
                    Active
                  </label>
                </div>
                <div className="form-field form-field--full">
                  <label htmlFor="obj-folder">Folder</label>
                  <input id="obj-folder" value={form.folder} onChange={set('folder')} placeholder="e.g. M31" spellCheck={false} />
                  {!form.folder.trim() && (
                    <span className="cell-muted" style={{ fontSize: '0.8rem' }}>
                      Without a folder, subs can't be imported to this object and it has no file sync.
                      {form.name.trim() && suggestObjectFolder(form.name) && (
                        <> <button type="button" className="btn btn-sm btn-ghost"
                          onClick={() => setForm(f => ({ ...f, folder: suggestObjectFolder(f.name) }))}>
                          Use “{suggestObjectFolder(form.name)}”
                        </button></>
                      )}
                    </span>
                  )}
                </div>
                <div className="form-field form-field--full">
                  <label>Mosaic</label>
                  <MosaicEditor value={mosaic} onChange={setMosaic} objectName={form.name} idPrefix="obj-mosaic"
                    hasCapturedTime={editingId !== null && (objects.find(o => o.id === editingId)?.total_seconds ?? 0) > 0} />
                </div>
                <div className="form-field form-field--full">
                  <label htmlFor="obj-comment">Comment</label>
                  <textarea id="obj-comment" value={form.comment} onChange={set('comment')} placeholder="Optional notes…" rows={2} />
                </div>
              </div>
              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? 'Saving…' : editingId !== null ? 'Update Object' : 'Save Object'}
                </button>
                <button type="button" className="btn btn-ghost" onClick={handleCancel}>Cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {plansForId !== null && (() => {
        const obj = objects.find(o => o.id === plansForId)
        if (!obj) return null
        return (
          <div className="modal-backdrop">
            <div className="modal-dialog modal-dialog--wide">
              <PlansPanel
                objectId={obj.id}
                objectName={obj.name}
                mosaicPanels={obj.mosaic_panels?.length}
                onClose={() => setPlansForId(null)}
                onActivePlanChange={has => setActivePlanObjectIds(prev => {
                  const s = new Set(prev)
                  has ? s.add(obj.id) : s.delete(obj.id)
                  return s
                })}
              />
            </div>
          </div>
        )
      })()}

      {syncPreview !== null && (
        <div className="modal-backdrop">
          <div className="modal-dialog modal-dialog--wide">
            <div className="modal-dialog__header">
              <span className="modal-dialog__title">{readOnly ? 'Subs' : 'Sync files'} — {syncPreview.obj.name}</span>
              <button className="btn btn-ghost" onClick={closeSyncPreview}>✕</button>
            </div>
            <p className="cell-muted" style={{ margin: '0 0 0.75rem', fontSize: '0.85rem' }}>
              {syncPreview.scan.presentCount} file{syncPreview.scan.presentCount !== 1 ? 's' : ''} in folder
              {' · '}{syncPreview.scan.recordedCount} imported record{syncPreview.scan.recordedCount !== 1 ? 's' : ''} for this object
              {' '}<span title="Files are matched by name with the extension ignored">(extensions ignored)</span>
            </p>
            {/* Read-only: the differences can't be applied here, so they are
                only counted, not laid out as changes. */}
            {readOnly ? (
              syncPreview.scan.changes.length > 0 || syncPreview.scan.unadjustable.length > 0 ? (
                <p className="cell-muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                  ⚠ The log differs from the files on disk in {syncPreview.scan.changes.length + syncPreview.scan.unadjustable.length} place{syncPreview.scan.changes.length + syncPreview.scan.unadjustable.length !== 1 ? 's' : ''} — sync from the self-hosted app.
                </p>
              ) : null
            ) : syncPreview.scan.changes.length === 0 && syncPreview.scan.unadjustable.length === 0 ? (
              <>
                <p style={{ color: '#4ade80', margin: 0 }}>✓ Everything in sync — session counts match the files on disk.</p>
                {syncPreview.scan.relinkCount > 0 && (
                  <p className="cell-muted" style={{ fontSize: '0.85rem', margin: '0.5rem 0 0' }}>
                    {syncPreview.scan.relinkCount} import record{syncPreview.scan.relinkCount !== 1 ? 's' : ''} aren't tied to their session entry yet — apply to link them, so deleting an entry also frees its subs for re-import.
                  </p>
                )}
              </>
            ) : (
              <>
                {syncPreview.scan.changes.length > 0 && (
                  <>
                    <p style={{ color: '#cbd5e1', margin: '0 0 0.5rem' }}>
                      Session entries will be set to the number of subs actually on disk:
                    </p>
                    <div style={{ overflowX: 'auto', marginBottom: '0.75rem' }}>
                      <table className="data-table">
                        <thead>
                          <tr><th>Session</th><th>Filter</th>{syncPreview.obj.mosaic_panels && <th>Panel</th>}<th>Exposure</th><th>On disk</th><th>Frames</th><th></th></tr>
                        </thead>
                        <tbody>
                          {syncPreview.scan.changes.map(c => (
                            <tr key={`${c.dateKey}|${c.filterId}|${c.exposureId}|${c.panel ?? ''}`}>
                              <td>
                                {c.sessionName}
                                {c.sessionId === null && <span className="type-badge" style={{ marginLeft: '0.4rem' }}>new session</span>}
                              </td>
                              <td><span className="type-badge">{c.filterName}</span></td>
                              {syncPreview.obj.mosaic_panels && (
                                <td>{c.panel ? <span className="panel-tag" style={{ marginLeft: 0 }}>{c.panel}</span> : <span className="cell-muted">none</span>}</td>
                              )}
                              <td>{c.duration}s</td>
                              <td>{c.diskFiles}</td>
                              <td>
                                {c.entryIds.length > 0 ? `${c.currentFrames} → ${c.newFrames}` : c.newFrames}
                                {c.entryIds.length === 0 && <span className="cell-muted"> (new entry)</span>}
                                {c.entryIds.length > 0 && c.newFrames === 0 && <span className="cell-muted"> (entry removed)</span>}
                                {c.entryIds.length > 1 && c.newFrames > 0 && <span className="cell-muted"> (merges {c.entryIds.length} entries)</span>}
                              </td>
                              <td className="cell-muted" style={{ fontSize: '0.8rem' }}>
                                {[
                                  c.addFiles.length ? `+${c.addFiles.length} file${c.addFiles.length !== 1 ? 's' : ''} registered` : null,
                                  c.missingFiles.length ? `−${c.missingFiles.length} stale record${c.missingFiles.length !== 1 ? 's' : ''}` : null,
                                ].filter(Boolean).join(' · ')}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
                {syncPreview.scan.unadjustable.length > 0 && (
                  <p className="cell-muted" style={{ fontSize: '0.85rem', margin: '0 0 0.5rem' }}>
                    ⚠ {syncPreview.scan.unadjustable.length} stale record{syncPreview.scan.unadjustable.length !== 1 ? 's' : ''} fit no
                    session/filter/exposure — removed without touching stats.
                  </p>
                )}
                {syncPreview.scan.unattributable > 0 && (
                  <p className="cell-muted" style={{ fontSize: '0.85rem', margin: '0 0 0.5rem' }}>
                    {syncPreview.scan.unattributable} file{syncPreview.scan.unattributable !== 1 ? 's' : ''} in the folder
                    {' '}match{syncPreview.scan.unattributable === 1 ? 'es' : ''} no pattern for this object (e.g. masters) — ignored.
                  </p>
                )}
              </>
            )}
            {/* ── Mosaic subs not yet in their panel folders ── */}
            {!readOnly && (syncPreview.scan.misplaced.length > 0 || moveMsg) && (
              <div style={{ marginTop: '0.75rem', display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
                {syncPreview.scan.misplaced.length > 0 && (
                  <>
                    <span className="cell-muted" style={{ fontSize: '0.85rem' }}>
                      {syncPreview.scan.misplaced.length} mosaic sub{syncPreview.scan.misplaced.length !== 1 ? 's sit' : ' sits'} directly
                      in a filter folder rather than in {syncPreview.scan.misplaced.length !== 1 ? 'their' : 'its'} panel folder.
                    </span>
                    <button className="btn btn-secondary" onClick={handleMoveIntoPanels}
                      disabled={moving !== null || syncApplying || syncingId !== null || qualityAnalyzing || qualityDeleting}
                      title="Each file is copied into <filter>/<panel>/, the copy is checked, and only then is the original removed. Nothing is overwritten.">
                      {moving ? `Moving… ${moving.current}/${moving.total}` : `Move ${syncPreview.scan.misplaced.length} into panel folders`}
                    </button>
                  </>
                )}
                {moveMsg && <span style={{ color: '#4ade80', fontSize: '0.85rem' }}>{moveMsg}</span>}
              </div>
            )}

            {/* ── Sub quality ── */}
            {syncPreview.scan.analyzableFiles.length > 0 && (
              <div style={{ marginTop: '0.75rem', borderTop: '1px solid #2a2a35', paddingTop: '0.75rem' }}>
                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    className="select-dark"
                    value={activeQualityFilterId ?? ''}
                    onChange={e => handleQualityFilterChange(e.target.value)}
                    disabled={qualityAnalyzing || qualityDeleting}
                  >
                    {analyzableFilters.map(f => (
                      <option key={f.id} value={f.id}>
                        {f.name} ({syncPreview.scan.analyzableFiles.filter(a => qualityGroupKey(a.filterId, a.panel) === f.id).length})
                      </option>
                    ))}
                  </select>
                  {/* Force a re-measure only for a filter this dialog actually
                      measured — one merely showing its saved analysis still
                      gets the cheap pass. */}
                  {(() => {
                    const measured = activeQualityFilterId != null && qualityMeasuredFilters.has(activeQualityFilterId)
                    return (
                      <button className="btn btn-secondary" onClick={() => handleAnalyzeQuality(measured)}
                        disabled={qualityAnalyzing || qualityDeleting || syncApplying || syncingId !== null || !qualityFilterFiles.length}
                        title={measured ? 'Measure all subs again and refresh the saved analysis' : 'Uses saved analysis where available; measures only new subs'}>
                        {qualityAnalyzing
                          ? `Analyzing… ${qualityProgress ? `${qualityProgress.current}/${qualityProgress.total}` : ''}`
                          : measured ? '↻ Re-analyze quality' : '📈 Analyze quality'}
                      </button>
                    )
                  })()}
                  {qualityAnalyzing && (
                    <button className="btn btn-ghost" onClick={() => qualityAbortRef.current?.abort()}>■ Stop</button>
                  )}
                  {/* Frontend mode only — backend mode never has the subs in
                      the browser, and shipping them over HTTP to blink is not
                      viable at ~50 MB each. */}
                  {qualityFilterFiles.length > 0 && (
                    <button className="btn btn-secondary" onClick={handleBlink}
                      disabled={blinkLoading || qualityAnalyzing || qualityDeleting || syncApplying}
                      title="Flick through this filter's subs and drop the bad ones by eye">
                      {blinkLoading ? 'Opening…' : `◫ Blink ${qualityFilterFiles.length}`}
                    </button>
                  )}
                  <select
                    className="select-dark"
                    value={qualityMetric}
                    onChange={e => handleQualityMetricChange(e.target.value as 'psfsw' | 'fwhm')}
                    disabled={qualityAnalyzing || qualityDeleting}
                    title="Both metrics are measured in one pass — this selects which one is shown"
                  >
                    <option value="psfsw">Signal (PSFSW)</option>
                    <option value="fwhm">Star size (FWHM)</option>
                  </select>
                  {qualityResults.size > 0 && (
                    <span className="cell-muted" style={{ fontSize: '0.8rem' }}>
                      {analyzableFilters.find(f => f.id === activeQualityFilterId)?.name}: {measuredPoints.length} of {qualityFilterFiles.length} measured
                      {qualityMetric === 'psfsw'
                        ? activeAnchor
                          ? ` · 1.0 = this target/filter's median of ${activeAnchor.subs} sub${activeAnchor.subs !== 1 ? 's' : ''}, fixed ${activeAnchor.set_at.slice(0, 10)}`
                          : readOnly ? ' · scale not fixed yet — 1.0 = the median of these subs' : ' · scale not fixed yet — analyze to set it'
                        : ' · px'} · {cullFiles.length} {qualityMetric === 'psfsw' ? 'below' : 'above'} the limit
                      {qualityUnmeasured > 0 ? ` · ${qualityUnmeasured} not measurable (kept)` : ''}
                    </span>
                  )}
                  {/* The scale is meant to stay put, so this sits behind a
                      confirm: it moves every number ever shown for the pair. */}
                  {!readOnly && qualityMetric === 'psfsw' && activeAnchor && !qualityAnalyzing && (
                    confirmRebaseline ? (
                      <span style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}>
                        <span style={{ color: '#fbbf24', fontSize: '0.8rem' }}>Move the 1.0 point to today's median? Past numbers shift.</span>
                        <button className="btn btn-sm" onClick={handleRebaseline} disabled={rebaselining}>
                          {rebaselining ? '…' : 'Re-baseline'}
                        </button>
                        <button className="btn btn-sm btn-ghost" onClick={() => setConfirmRebaseline(false)} disabled={rebaselining}>Cancel</button>
                      </span>
                    ) : (
                      <button className="btn btn-ghost btn-sm" onClick={() => setConfirmRebaseline(true)}
                        title="Re-fix the 1.0 point to this target/filter's median as it stands now">
                        ↺ Re-baseline
                      </button>
                    )
                  )}
                </div>
                {/* Open from the first analysis onward. A filter with nothing to
                    plot yet shows why, rather than collapsing the pane shut. */}
                {qualityPaneOpen && !(qualityThreshold != null && qualityPoints.length > 0) && (
                  <p className="cell-muted" style={{ fontSize: '0.8rem', margin: '0.5rem 0' }}>
                    {qualityResults.size > 0
                      ? `No ${qualityMetric === 'psfsw' ? 'PSFSW' : 'FWHM'} values for this filter — its subs couldn't be measured.`
                      : `No saved analysis for this filter — analyze quality to measure its ${qualityFilterFiles.length} sub${qualityFilterFiles.length !== 1 ? 's' : ''}.`}
                  </p>
                )}
                {qualityPaneOpen && qualityThreshold != null && qualityPoints.length > 0 && (
                  <>
                    <p className="cell-muted" style={{ fontSize: '0.8rem', margin: '0.5rem 0' }}>
                      {readOnly
                        ? `Drag the ▸ handle to see which subs fall ${qualityMetric === 'psfsw' ? 'below' : 'above'} a limit — nothing is deleted here.`
                        : `Drag the ▸ handle to set the limit — subs ${qualityMetric === 'psfsw' ? 'below' : 'above'} it (including derived copies) are deleted from disk.`}
                      {handDroppedHere > 0 && ` ${handDroppedHere} more dropped by eye in blink.`}
                    </p>
                    <SnrChart points={qualityPoints} threshold={qualityThreshold} onThresholdChange={setQualityThreshold}
                      metricLabel={qualityMetric === 'psfsw' ? 'PSFSW' : 'FWHM (px)'}
                      goodDirection={qualityMetric === 'psfsw' ? 'above' : 'below'}
                      droppedFiles={droppedSubs} disabled={qualityAnalyzing}
                      />
                  </>
                )}
                {/* Outside the chart's own gate: blinking and dropping by eye
                    is a complete workflow on its own, so the cull controls have
                    to be reachable without running an analysis first. Always
                    rendered once there is anything to cull (the buttons
                    disable rather than disappear) so dragging the limit across
                    the 0-excluded boundary doesn't resize the panel and jerk
                    the handle. */}
                {(cullFiles.length > 0 || (qualityPaneOpen && qualityThreshold != null && qualityPoints.length > 0)) && (
                  <div style={{ marginTop: '0.5rem', display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                    <button className="btn btn-ghost" onClick={() => setShowCullList(true)} disabled={cullFiles.length === 0}>
                      📋 View {cullFiles.length} excluded…
                    </button>
                    {readOnly ? null : confirmDeleteSubs && cullFiles.length > 0 ? (
                      <>
                        <span style={{ color: '#f87171', fontSize: '0.85rem' }}>
                          Permanently delete {cullFiles.length} sub{cullFiles.length !== 1 ? 's' : ''} from disk?
                        </span>
                        <button className="btn btn-danger" onClick={handleDeleteBelowLimit} disabled={qualityDeleting}>
                          {qualityDeleting ? 'Deleting…' : 'Yes, delete'}
                        </button>
                        <button className="btn btn-ghost" onClick={() => setConfirmDeleteSubs(false)} disabled={qualityDeleting}>Cancel</button>
                      </>
                    ) : (
                      <button className="btn btn-danger" onClick={() => setConfirmDeleteSubs(true)}
                        disabled={cullFiles.length === 0 || qualityDeleting || qualityAnalyzing || syncingId !== null}>
                        🗑 Delete {cullFiles.length} sub{cullFiles.length !== 1 ? 's' : ''}
                        {handDroppedHere > 0 && cullFiles.length > handDroppedHere ? ` (${handDroppedHere} by eye)` : ''}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {showCullList && (
              <FileListDialog
                title={`Subs excluded by the ${qualityMetric === 'psfsw' ? 'PSFSW' : 'FWHM'} limit — ${syncPreview.obj.name}`}
                files={cullFiles}
                onClose={() => setShowCullList(false)}
              />
            )}

            <div className="form-actions">
              {!readOnly && (syncPreview.scan.changes.length > 0 || syncPreview.scan.unadjustable.length > 0 || syncPreview.scan.relinkCount > 0) && (
                <button className="btn btn-primary" onClick={handleApplySync} disabled={syncApplying || syncingId !== null || qualityDeleting}>
                  {syncApplying ? 'Applying…' : `Apply ${syncPreview.scan.changes.length} change${syncPreview.scan.changes.length !== 1 ? 's' : ''}${
                    syncPreview.scan.addCount > 0 ? ` · register ${syncPreview.scan.addCount}` : ''}${
                    syncPreview.scan.missingCount > 0 ? ` · drop ${syncPreview.scan.missingCount}` : ''}${
                    syncPreview.scan.relinkCount > 0 ? ` · link ${syncPreview.scan.relinkCount}` : ''}`}
                </button>
              )}
              <button className="btn btn-ghost" onClick={closeSyncPreview}>
                {!readOnly && (syncPreview.scan.changes.length > 0 || syncPreview.scan.unadjustable.length > 0) ? 'Cancel' : 'Close'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmingId !== null && (() => {
        const obj = objects.find(o => o.id === confirmingId)
        return (
          <div className="modal-backdrop">
            <div className="modal-dialog">
              <div className="modal-dialog__header">
                <span className="modal-dialog__title">Delete object?</span>
              </div>
              <p style={{ color: '#cbd5e1', margin: 0 }}>
                <strong style={{ color: '#e2e8f0' }}>{obj?.name}</strong> will be permanently deleted, along with its
                session entries, plans and import records. Subs already on disk are left alone — and stop counting as
                imported, so they can be imported again.
              </p>
              <div className="form-actions">
                <button className="btn btn-danger" onClick={() => handleDelete(confirmingId)} disabled={deletingId === confirmingId}>
                  {deletingId === confirmingId ? 'Deleting…' : 'Delete'}
                </button>
                <button className="btn btn-ghost" onClick={() => setConfirmingId(null)}>Cancel</button>
              </div>
            </div>
          </div>
        )
      })()}

      {unmosaic && (() => {
        const { obj, plan, progress, outcome } = unmosaic
        const busy = progress !== null
        const subs = (n: number) => `${n} entr${n !== 1 ? 'ies' : 'y'}`
        const path = (f: string | null) => f ? <code className="inline-code">{f}</code> : <span className="cell-muted">no folder</span>
        return (
          <div className="modal-backdrop">
            <div className="modal-dialog">
              <div className="modal-dialog__header">
                <span className="modal-dialog__title">{outcome ? 'Mosaic removed' : 'Remove mosaic?'}</span>
              </div>
              {error && <div className="error-banner">{error}</div>}
              {outcome ? (
                <div style={{ color: '#cbd5e1' }}>
                  {outcome.map((l, i) => <p key={i} style={{ margin: '0 0 0.4rem' }}>{l}</p>)}
                </div>
              ) : (
                <div style={{ color: '#cbd5e1' }}>
                  <p style={{ margin: '0 0 0.6rem' }}>
                    Are you sure you want <strong style={{ color: '#e2e8f0' }}>{obj.name}</strong> to stop being a mosaic?
                    {' '}This can't be undone from here.
                  </p>
                  {plan.mode === 'plain' && (
                    <p style={{ margin: 0 }}>No panel has recorded subs, so only the layout is removed. No files are moved.</p>
                  )}
                  {plan.mode === 'flatten' && (
                    <p style={{ margin: 0 }}>
                      Only panel <strong>{plan.parts[0].panel}</strong> has recorded subs ({subs(plan.parts[0].entries)}).
                      {' '}The object keeps its name; its files move up out of the panel folder
                      (<code className="inline-code">{obj.folder ?? '…'}/&lt;filter&gt;/{plan.parts[0].panel}</code> → <code className="inline-code">{plan.parts[0].folder ?? '…'}/&lt;filter&gt;</code>),
                      {' '}and its aliases become <code className="inline-code">{plan.parts[0].aliases}</code> so the suffixed filenames still match.
                    </p>
                  )}
                  {plan.mode === 'split' && (
                    <>
                      <p style={{ margin: '0 0 0.4rem' }}>It will be split into one object per panel with recorded subs, each with a copy of its plans and its own PSFSW scale:</p>
                      <ul style={{ margin: '0 0 0.6rem', paddingLeft: '1.2rem' }}>
                        {plan.parts.map(p => (
                          <li key={p.panel}>
                            <strong style={{ color: '#e2e8f0' }}>{p.name}</strong> — panel {p.panel}, {subs(p.entries)}, folder {path(p.folder)}
                            {p.objectId === obj.id && <span className="cell-muted"> (this object, renamed)</span>}
                          </li>
                        ))}
                      </ul>
                      {plan.keepsOriginal && (
                        <p style={{ margin: '0 0 0.4rem' }}>
                          {obj.name} keeps its name and its {subs(plan.unpanelledEntries)} with no panel.
                        </p>
                      )}
                      <p style={{ margin: 0 }}>
                        Files move from each panel folder to the new object's folder
                        (<code className="inline-code">{obj.folder ?? '…'}/&lt;filter&gt;/{plan.parts[0].panel}</code> → <code className="inline-code">{plan.parts[0].folder ?? '…'}/&lt;filter&gt;</code>).
                      </p>
                    </>
                  )}
                  {plan.mode !== 'plain' && (
                    <p className="cell-muted" style={{ margin: '0.6rem 0 0', fontSize: '0.85rem' }}>
                      Each file is copied and checked before its original is removed. Nothing is deleted; files that can't
                      be moved stay where they are.
                    </p>
                  )}
                  {progress && <p style={{ margin: '0.6rem 0 0' }}>{progress}</p>}
                </div>
              )}
              <div className="form-actions">
                {outcome ? (
                  <button className="btn btn-primary" onClick={closeUnmosaic}>Done</button>
                ) : (
                  <>
                    <button className="btn btn-danger" onClick={handleConfirmUnmosaic} disabled={busy}>
                      {busy ? 'Working…' : plan.mode === 'split' ? `Split into ${plan.parts.length} objects` : 'Remove mosaic'}
                    </button>
                    <button className="btn btn-ghost" onClick={closeUnmosaic} disabled={busy}>Cancel</button>
                  </>
                )}
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
