import type { Affine } from '@developmentseed/affine';
import type { GeoZarrMetadata } from '@developmentseed/geozarr';
import type { Vector3 } from 'deck.gl-voxel';
import type { NumberDataType, Array as ZarrArray } from 'zarrita';
import type { FieldMetadata } from '../arrays/array-interpretation.js';
import type { SourceChunkCache } from '../chunks/source-chunk-cache.js';

/**
 * Default sample limit for either the selected source grid or the prepared output.
 * The two-million-sample default limits dense output work before rendering.
 * Callers can override it. It is an application limit rather than a Zarr or GPU
 * limit and does not account for an entire browser tab's memory.
 */
export const DEFAULT_MAX_CELLS = 2_000_000;

/**
 * Readiness is separate from the numeric value because both an unloaded sample
 * and a known missing value use NaN. Renderers can leave both empty while progress
 * logic still distinguishes data that may arrive from data that is already absent.
 */
export const GridSampleStatus = {
  Unread: 0,
  Valid: 1,
  Missing: 2,
} as const;

/**
 * Native grid indices in XYZ order with an exclusive end. A step of two selects
 * every other sample without averaging neighboring values. This reduces output
 * allocations but does not split or shrink compressed source chunks on the server.
 */
export interface GridRegion {
  readonly start: Vector3;
  readonly end: Vector3;
  readonly step?: Vector3;
}

/** Placement for plain Zarr. Origin is the first cell edge and spacing is signed. */
export interface GridPlacement {
  /** XYZ corner in source units. Z is in physical meters and increases upward. */
  readonly origin: Vector3;

  /** Signed cell sizes. XY uses source units and Z uses physical meters. */
  readonly spacing: Vector3;

  /** XY CRS code. Omit for local Cartesian coordinates. No reprojection is performed here. */
  readonly crs?: string;
}

/** Regular vertical cells in positive-up physical meters. Spacing may be negative. */
export interface GridVerticalAxis {
  /** First cell edge. The first center is origin + spacing / 2. */
  readonly origin: number;
  readonly spacing: number;
  readonly count: number;
}

/**
 * Heights or depths in meters with positive up. Keeps stored cell bounds when available.
 */
export interface GridVerticalCoordinates {
  /**
   * An axis has one center per Z index. Columns use one center per sample in value order.
   */
  readonly layout: 'axis' | 'columns';
  readonly centers: Float64Array;

  /**
   * Regular cells defined by placement or requested sampling.
   * Keeps the cell size when only one Z sample is selected.
   * Stored coordinate arrays keep their centers and bounds instead.
   */
  readonly regular?: GridVerticalAxis;

  /** Two positive-up meter endpoints per Z index. Present only for one-dimensional axes. */
  readonly bounds?: Float64Array;
}

/**
 * Prepared values and physical coordinates shared by both render modes. Treat arrays as read-only.
 */
export interface PreparedGrid {
  readonly field: FieldMetadata;
  readonly region: GridRegion;

  /** Fixed indices by stored dimension number. Spatial dimensions are not selected here. */
  readonly selection: Readonly<Record<number, number>>;
  readonly dimensions: Vector3;

  /** Output index bounds that may have changed. The end index is excluded. */
  readonly changedRegion: { readonly start: Vector3; readonly end: Vector3 };

  /** Values after scale and offset with X changing fastest. Missing and unread values are NaN. */
  readonly values: Float32Array;

  /**
   * Codes from {@link GridSampleStatus} for this selected source region.
   * Missing also covers unusable physical coordinates or targets outside their support.
   */
  readonly readiness: Uint8Array;

  /**
   * Maps output column and row indices to sample centers in the source CRS.
   * For affine [a, b, c, d, e, f] the center is
   * x = a * column + b * row + c and y = d * column + e * row + f.
   */
  readonly horizontal: {
    readonly affine: Affine;
    readonly crs: GeoZarrMetadata['crs'] | undefined;
  };
  readonly vertical: GridVerticalCoordinates;

  /** Positive-up ground meters in X-fastest XY order. Omit for a zero reference surface. */
  readonly ground?: Float32Array;

  /**
   * Native measured coverage for cells when scalar values come from an overview.
   * Volumes use the sampled values and readiness above. Coverage arrays stay read-only.
   */
  readonly nativeCoverage?: {
    readonly dimensions: Vector3;
    readonly horizontal: PreparedGrid['horizontal'];
    readonly vertical: GridVerticalCoordinates;
    /** Packed measured-cell flags with the least-significant bit first. */
    readonly validity: Uint8Array;
    readonly ground: Float32Array;
    /** Unmasked scalar samples in this grid's output order. */
    readonly values: Float32Array;
  };

  /** Regular interval sampling uses the output cell size to approximate stored cell thickness. */
  readonly verticalSampling: 'native' | 'linear' | 'interval';
}

/** Source index bounds to load inside the prepared region. Omitted areas remain unread. */
export interface GridReadRegion {
  readonly start: Vector3;
  readonly end: Vector3;

  /** Added to the request priority for this region. Lower numbers start first. */
  readonly priority?: number;
}

/**
 * Opened mask and ground arrays with their native grid placement.
 * Selecting a scalar overview does not resize these helper arrays.
 */
export interface GridCoverageSource {
  readonly field: FieldMetadata;
  readonly selection: Readonly<Record<number, number>>;
  /** Placement of the first native sample center. */
  readonly horizontal: PreparedGrid['horizontal'];
  readonly vertical: GridVerticalCoordinates;
  readonly cache: SourceChunkCache;
  readonly validity?: ZarrArray<NumberDataType>;
  readonly ground?: ZarrArray<NumberDataType>;
}

/** Options for preparing a bounded grid. Rendering and display settings are separate. */
export interface PrepareGridOptions {
  /** Scores a source XY position for camera scheduling. Lower scores read first. */
  readonly priorityForPosition?: (x: number, y: number) => number;

  /**
   * XY bounds in the finest grid for native validity and ground reads.
   * The scalar region can use a coarser resolution. Only X/Y indices apply here.
   * Height selection comes from region and keeps the stored physical coordinates.
   */
  readonly nativeRegion?: GridRegion;

  /** Optional native validity and ground arrays. They share the scalar read's cancellation. */
  readonly coverage?: GridCoverageSource;

  /** Earlier measured coverage that must stay hidden here even when categories are filtered. */
  readonly excludedCoverage?: readonly GridCoverageSource[];

  readonly cache: SourceChunkCache;
  readonly region: GridRegion;

  /**
   * Source regions to read inside region. Omit to read the whole region.
   * An empty list skips scalar reads. Samples with valid coordinates then stay unread.
   * Coordinates still describe the whole prepared region so camera changes do not move the grid.
   */
  readonly readRegions?: readonly GridReadRegion[];

  /** Required for every time or unassigned dimension. Indices are checked before reading chunks. */
  readonly selection?: Readonly<Record<number, number>>;

  /** Required for plain Zarr. Stored physical Z coordinates take precedence over placement Z. */
  readonly placement?: GridPlacement;

  /** Native Z intervals in positive-up meters when the store has no physical coordinate array. */
  readonly verticalBounds?: readonly (readonly [number, number])[];

  /**
   * Resamples heights or depths onto regular cells. Omit to keep stored positions and cell bounds.
   * Linear sampling needs neighboring centers inside region and does not extrapolate.
   * Stored intervals use the value whose bounds contain the target height. Gaps stay missing.
   */
  readonly vertical?: GridVerticalAxis;

  /**
   * Maximum scalar samples in either the selected source grid or the output grid.
   * Native validity can cover more cells and stays bounded by maxBytes.
   * @default 2000000
   */
  readonly maxCells?: number;

  /**
   * Byte limit for prepared values and coordinates plus temporary reads and one progress snapshot.
   * Source chunk decoding and the chunk cache use separate memory.
   * Extra snapshots kept by the caller are also outside this limit.
   * @default 134217728
   */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;

  /**
   * Forwarded to every source chunk read. Lower numbers start first.
   * @default 0
   */
  readonly priority?: number;

  /**
   * Publishes owned value and readiness snapshots after source chunks finish.
   * Intermediate updates are at least 50 ms apart to avoid repeatedly copying the
   * full output. The first update and the final chunk bypass that wait.
   */
  readonly onProgress?: (grid: PreparedGrid) => void;
}
