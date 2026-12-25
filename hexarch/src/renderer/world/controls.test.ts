import { expect, it } from 'vitest'
import { isTrackpad } from './controls'

const wheel = (deltaX: number, deltaY: number, wheelDeltaY: number | undefined, deltaMode = 0) => ({ deltaX, deltaY, deltaMode, wheelDeltaY })

it('tells trackpads from mouse wheels as Chromium reports them', () => {
  expect(isTrackpad(wheel(0, 3, -9))).toBe(true)
  expect(isTrackpad(wheel(-4, 1, -3))).toBe(true)
  expect(isTrackpad(wheel(0, 40, -120))).toBe(true) // a brisk two-finger swipe
  expect(isTrackpad(wheel(0, 4.000244140625, -120))).toBe(false) // first notch of a Mac mouse
  expect(isTrackpad(wheel(0, 100, -120))).toBe(false)
  expect(isTrackpad(wheel(0, 240, -240))).toBe(false)
  expect(isTrackpad(wheel(0, 3, -120, 1))).toBe(false) // line mode
})
