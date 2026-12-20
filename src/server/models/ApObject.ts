export interface ApObject {
  id: number
  name: string
  type: number
  position_json: string
  comment: string | null
  active: boolean
  aliases: string | null
  priority: number
  folder: string | null
  /** Mosaic grid; 1×1 for a plain object. */
  mosaic_rows: number
  mosaic_cols: number
  /** Panel suffixes, row-major, rows × cols long; null for a plain object. */
  mosaic_panels: string[] | null
  total_seconds: number
  /** Captured time on entries not linked to any plan. */
  unassigned_seconds: number
}

export interface FilterExposureStat {
  duration: number
  frames: number
}

export interface PanelStat {
  panel: string | null
  total_seconds: number
}

export interface ObjectFilterStat {
  filter_name: string | null
  total_seconds: number
  // Per-exposure frame counts; populated by the per-object stats only.
  exposures?: FilterExposureStat[]
  // Per-panel split for mosaics; per-object stats only.
  panels?: PanelStat[]
}

export interface PanelProgress {
  panel: string | null
  captured_seconds: number
  total_frames: number
}

export interface PlanProgressItem {
  filter_id: number
  filter_name: string | null
  /** Per panel for a mosaic — the whole object's target is this × panel count. */
  target_minutes: number
  captured_seconds: number
  total_frames: number
  panels?: PanelProgress[]
}

/**
 * What turning a mosaic back into a plain object does. `plain`: no panel has
 * entries, only the layout goes. `flatten`: one panel has entries, the object
 * keeps its name and that panel's subs move up out of the panel folder. `split`:
 * each panel with entries becomes its own object, named and foldered
 * `<name><suffix>`.
 */
export interface MosaicSplitPart {
  panel: string
  objectId: number | null   // null in a dry run for an object not yet created
  name: string
  folder: string | null
  aliases: string | null
  entries: number
}
export interface MosaicSplitResult {
  mode: 'plain' | 'flatten' | 'split'
  /** In a split, whether the original object stays as itself: it has entries
      that carry no panel, so it can't become one of the parts. */
  keepsOriginal: boolean
  unpanelledEntries: number
  parts: MosaicSplitPart[]
}

type Computed = 'id' | 'total_seconds' | 'unassigned_seconds'
export type CreateApObjectDto = Omit<ApObject, Computed>
export type UpdateApObjectDto = Partial<Omit<ApObject, Computed>>
