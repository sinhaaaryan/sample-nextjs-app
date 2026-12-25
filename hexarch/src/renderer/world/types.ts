import type { Ref } from 'react'
import type { EngineId, Hex, LoopKind, LoopWeight, UnitStatus } from '@shared/types'

/** What the map needs to draw, already boiled down from the realm snapshot. */
export interface WorldModel {
  seed: number
  cities: WorldCity[]
  units: WorldUnit[]
  selectedUnitId?: string
  selectedCityId?: string
}

export interface WorldCity {
  id: string
  name: string
  hex: Hex
  color: number
  /** 1 hamlet to 4 metropolis, from the size of the repository. */
  size: 1 | 2 | 3 | 4
  units: number
  working: number
  backlog: number
  changedFiles: number
  /** Heaviest open loop belonging to the city itself. */
  loop?: { kind: LoopKind; weight: LoopWeight }
  missing: boolean
}

export interface WorldUnit {
  id: string
  name: string
  cityId: string
  hex: Hex
  /** Banner color index of the unit's city. */
  color: number
  engine: EngineId
  status: UnitStatus
  activity: string
  escorts: { id: string; status: 'working' | 'done' | 'failed' | 'stopped' }[]
  /** Heaviest open loop, if any. */
  loop?: { kind: LoopKind; weight: LoopWeight }
}

export interface WorldCanvasProps {
  model: WorldModel
  onSelectUnit(unitId: string): void
  onSelectCity(cityId: string): void
  /** Click on empty ground. */
  onDeselect(): void
  /** Right-click on ground with a unit selected. */
  onMoveUnit(unitId: string, hex: Hex): void
  /** Right-click on empty ground with no unit selected; screen position for a context menu. */
  onGroundMenu(hex: Hex, at: { x: number; y: number }): void
  /** Space the HUD covers, in CSS px, so that flying to a hex centers it in what is left. */
  insets: { top: number; right: number; bottom: number; left: number }
  ref?: Ref<WorldHandle>
}

export interface WorldHandle {
  flyTo(hex: Hex, options?: { close?: boolean }): void
  /** Fit every city and unit in view. */
  frameAll(): void
  zoomBy(factor: number): void
}

/** Shares terrain with the canvas; draws the camera's footprint and jumps on click. */
export interface MinimapProps {
  model: WorldModel
  width: number
  height: number
  onJump(hex: Hex): void
}
