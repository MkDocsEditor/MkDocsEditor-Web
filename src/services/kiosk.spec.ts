import { beforeEach, describe, expect, it } from 'vitest'

import { addDot, kioskIdle, markKioskSwitch, samePattern, takeKioskSwitch } from './kiosk'

function draw(...dots: number[]): number[] {
  return dots.reduce<number[]>((pattern, dot) => addDot(pattern, dot), [])
}

describe('pattern', () => {
  it('takes a dot passed over on the way, as on phones', () => {
    expect(draw(0, 2)).toEqual([0, 1, 2])
    expect(draw(0, 8)).toEqual([0, 4, 8])
    expect(draw(6, 0)).toEqual([6, 3, 0])
    expect(draw(1, 7)).toEqual([1, 4, 7])
    // a knight's move passes no dot
    expect(draw(0, 5)).toEqual([0, 5])
    // a dot used before is not taken again
    expect(draw(1, 0, 2)).toEqual([1, 0, 2])
  })

  it('uses each dot once', () => {
    expect(draw(4, 5, 4, 3)).toEqual([4, 5, 3])
    expect(draw(9, -1, 3)).toEqual([3])
  })

  it('compares patterns dot by dot', () => {
    expect(samePattern([0, 1, 2, 5], [0, 1, 2, 5])).toBe(true)
    expect(samePattern([0, 1, 2, 5], [5, 2, 1, 0])).toBe(false)
    expect(samePattern([0, 1, 2], [0, 1, 2, 5])).toBe(false)
  })
})

describe('switch marker', () => {
  beforeEach(() => sessionStorage.clear())

  it('keeps the new user on the reload right after a switch, once', () => {
    markKioskSwitch(1_000)
    expect(takeKioskSwitch(2_000)).toBe(true)
    expect(takeKioskSwitch(2_000)).toBe(false)
  })

  it('ignores a marker left over from long ago', () => {
    markKioskSwitch(1_000)
    expect(takeKioskSwitch(1_000 + 61_000)).toBe(false)
    expect(takeKioskSwitch(5_000)).toBe(false)
  })
})

describe('kioskIdle', () => {
  function setup(touchResult: () => Promise<boolean> = async () => true) {
    let time = 0
    const touches: number[] = []
    const warnings: (number | null)[] = []
    let expired = 0
    const idle = kioskIdle({
      now: () => time,
      touch: () => {
        touches.push(time)
        return touchResult()
      },
      onWarn: (seconds) => warnings.push(seconds),
      onExpire: () => expired++,
    })
    return {
      idle,
      touches,
      warnings,
      expired: () => expired,
      at: (ms: number) => {
        time = ms
      },
    }
  }

  it('touches the server on activity, at most every 30 s', async () => {
    const s = setup()
    s.at(10_000)
    s.idle.activity()
    s.at(31_000)
    s.idle.activity()
    s.idle.activity()
    await Promise.resolve()
    s.at(50_000)
    s.idle.activity()
    expect(s.touches).toEqual([31_000])
  })

  it('warns in the last 20 s and goes back before the server does', () => {
    const s = setup()
    s.at(90_000)
    s.idle.tick()
    expect(s.warnings).toEqual([])
    s.at(100_000)
    s.idle.tick()
    expect(s.warnings).toEqual([15])
    s.at(115_000)
    s.idle.tick()
    expect(s.expired()).toBe(1)
    s.idle.tick()
    expect(s.expired()).toBe(1)
  })

  it('a touch moves the end on and clears the warning', async () => {
    const s = setup()
    s.at(100_000)
    s.idle.tick()
    s.idle.activity()
    await new Promise((resolve) => setTimeout(resolve))
    expect(s.warnings).toEqual([15, null])
    s.at(200_000)
    s.idle.tick()
    expect(s.expired()).toBe(0)
  })

  it('ends when the server says the switch is over', async () => {
    const s = setup(async () => false)
    s.at(40_000)
    s.idle.activity()
    await new Promise((resolve) => setTimeout(resolve))
    expect(s.expired()).toBe(1)
  })

  it('tries again after a touch that failed', async () => {
    const s = setup(async () => {
      throw new Error('offline')
    })
    s.at(40_000)
    s.idle.activity()
    await new Promise((resolve) => setTimeout(resolve))
    s.idle.activity()
    expect(s.touches).toEqual([40_000, 40_000])
    expect(s.expired()).toBe(0)
  })
})
