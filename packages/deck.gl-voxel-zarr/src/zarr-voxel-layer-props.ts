import type {
  CellMesh,
  RaymarchVoxelLayerProps,
  VoxelCellLayerProps,
  VoxelData,
} from 'deck.gl-voxel';
import type { FieldMetadata } from './arrays/array-interpretation.js';
import type { PreparedGrid } from './grid-preparation/grid-types.js';
import type { GridReader, ZarrGridReaderOptions } from './grid-reader.js';
import type { ZarrFetch, ZarrLoadOptions } from './layer-requests.js';
import type { ZarrStoreInput } from './storage/store-types.js';
import type {
  GridViewReader,
  openZarrGridViewReader,
} from './viewport-loading/grid-view-reader.js';

/** One immutable displayed cell mesh with its source metadata for application picking. */
export interface ZarrCellDisplay {
  /** Stable within this field while its native footprint stays selected. */
  readonly id: string;
  readonly mesh: CellMesh;
  readonly field: FieldMetadata;
}

/**
 * Options for {@link openZarrGridViewReader}. The layer
 * manages cancellation of opening and grid reads.
 */
export type ZarrGridSourceOptions = Omit<
  ZarrGridReaderOptions,
  'signal' | 'fetch' | 'maxCacheBytes' | 'maxRequests'
>;

/** Source selection and loading settings shared by volume and cells. */
type ZarrSourceLayerProps = {
  /**
   * Store URL or opened store or shared GridReader. A function can open any of these.
   * The layer passes a cancellation signal to that function.
   * An opened GridReader remains caller-owned and can be shared across views.
   */
  source:
    ZarrStoreInput | GridReader | ((signal: AbortSignal) => Promise<ZarrStoreInput | GridReader>);

  /**
   * Field selection and placement passed to {@link openZarrGridViewReader}.
   * Omit field when the store has only one field. Equivalent options keep the reader open.
   * An opened GridReader keeps its own field options and budgets.
   */
  sourceOptions?: ZarrGridSourceOptions;

  /** Earlier selected fields whose measured coverage owns overlaps before category filtering. */
  excludeSources?: readonly GridReader[];

  /**
   * Borrows immutable meshes after a cell display changes during progress or completion.
   * Useful for application picking. The list contains every currently displayed region.
   * Keep its arrays unchanged so drawing and picking agree. Dense prepared grids are not retained.
   */
  onCellsUpdate?: (cells: readonly ZarrCellDisplay[]) => void;

  /**
   * Maximum scalar samples in the selected source grid or prepared output.
   * Native validity can describe more cells and uses the reader's byte budget.
   * Overrides sourceOptions.maxCells when opening a store.
   * A supplied GridReader keeps its read budget. This prop still limits geographic volume output.
   * Grid copies and sample status arrays and cached chunks use additional memory.
   * @default The opened reader's maxCells or DEFAULT_MAX_CELLS
   */
  maxCells?: number;

  /**
   * Handles requests for a source URL. Return an unparsed Response.
   * Preserve context.request when rewriting URLs so ranges and cancellation keep working.
   * A custom source opener configures its own transport.
   */
  fetch?: ZarrFetch;

  /**
   * HTTP settings for a source URL. Supports core.fetch and the older fetch alias.
   * Pass a new object when settings change.
   */
  loadOptions?: ZarrLoadOptions;

  /**
   * Zero-based time index. Use zero for a field with no time axis.
   * @default 0
   */
  frameIndex?: number;

  /**
   * Fixed indices for extra dimensions such as forecast run or ensemble member. Use frameIndex for time. Changes
   * reuse metadata and native chunks.
   */
  selection?: Readonly<Record<number, number>>;

  /**
   * Prepared samples for either render mode. Native cells publish each completed
   * region separately. Camera selection may leave samples unread. Treat arrays as read-only.
   */
  onGridLoad?: (grid: PreparedGrid) => void;

  /**
   * Partial prepared grids during a region read. Value and status arrays are
   * copied. Native masked cells publish completed regions through onCellsUpdate
   * instead. Treat all arrays as read-only.
   */
  onGridProgress?: (grid: PreparedGrid) => void;

  /**
   * Byte limit for cached decoded chunks when opening a store. A supplied GridReader keeps its own budget.
   * Displayed grids and pending reads and GPU resources are outside this limit.
   * Removes the least recently used native chunks.
   * @default 67108864
   */
  maxCacheBytes?: number;

  /**
   * Timeout in milliseconds for opening or reading a frame. Zero disables the timeout.
   * @default 0
   */
  requestTimeout?: number;

  /**
   * Maximum native chunk reads running at once when opening a store. A supplied GridReader keeps its own limit.
   * @default 6
   */
  maxRequests?: number;

  /**
   * Wait this many milliseconds after camera movement before starting a read.
   * Frame changes load immediately.
   * @default 80
   */
  debounceTime?: number;

  /**
   * Receives partial volume data in volume or isosurface mode.
   * Missing and unread samples are NaN. Treat the arrays as read-only.
   */
  onVolumeProgress?: (volume: VoxelData) => void;

  /** Borrows the opened view for inspection. The layer owns its reads and disposal. */
  onSourceLoad?: (reader: GridViewReader) => void;

  /**
   * Receives completed volume data in volume or isosurface mode.
   * Camera selection may leave samples unread and call this again for the same time index.
   * Treat the arrays as read-only.
   */
  onVolumeLoad?: (volume: VoxelData) => void;

  /**
   * Reports when the requested frame starts loading and when it finishes or fails.
   */
  onLoadStateChange?: (loading: boolean) => void;
};

/** Volume and isosurface settings combined with the shared source options. */
export type ZarrVolumeLayerProps = ZarrSourceLayerProps &
  Omit<RaymarchVoxelLayerProps, 'volume' | 'fetch' | 'loadOptions'>;

/** Cell display settings combined with the shared source options. */
export type ZarrCellLayerProps = ZarrSourceLayerProps &
  Omit<VoxelCellLayerProps, 'mesh' | 'fetch' | 'loadOptions'> & {
    /**
     * Data range divided evenly across palette bins when preparing cells.
     * Values outside the range use the first or last bin.
     * @default [0, 1]
     */
    valueRange?: readonly [number, number];
  };

/** One opened field with mode-specific renderer settings. */
export type ZarrVoxelLayerProps = ZarrVolumeLayerProps | ZarrCellLayerProps;
