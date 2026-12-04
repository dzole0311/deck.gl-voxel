import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';

/** State of one source chunk or independently prepared cell region for the current view. */
export interface VoxelDebugChunk {
  readonly id: string;
  /** Bounds relative to geometry. Zero is its start and one is its end on each axis. */
  readonly min: Vector3;
  readonly max: Vector3;
  readonly selected: boolean;
  readonly priority: number;
  /** Ready means prepared for this view. Cached means a previous read was reused. */
  readonly status: 'outside' | 'queued' | 'loading' | 'ready' | 'cached' | 'cancelled' | 'error';
  /** Optional source resolution and displayed contribution details for multiscale readers. */
  readonly details?: string;
  /** A completed read with no displayed native cells and no outline to draw. */
  readonly empty?: boolean;
}

/**
 * Read-only loading diagnostics. Cache bytes describe decoded source chunks.
 * Prepared grids and retained meshes and GPU buffers use separate memory.
 */
export interface VoxelDebugState {
  /** Cells with native masks report prepared regions. Other reads report source chunks. */
  readonly unit?: 'chunk' | 'region';
  readonly frameIndex: number;
  readonly geometry: VoxelGeometry;
  readonly volumeToClip: readonly number[];
  readonly chunks: readonly VoxelDebugChunk[];
  readonly cacheBytes: number;
  readonly maxCacheBytes: number;
  readonly reusedView: boolean;
}
