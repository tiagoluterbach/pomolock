import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TimerRunner } from '@/components/timer/TimerRunner'
import { useTimerStore } from '@/stores/timerStore'
import { TEST_ALARM_EVENT, type TestAlarmDetail } from '@/types'

// Without a user gesture there is no AudioContext, so the alarm uses <audio>.
class FakeAudio {
    static played: FakeAudio[] = []
    volume = 1
    currentTime = 0
    onended: (() => void) | null = null
    paused = true
    constructor(public src: string) {}
    play() {
        this.paused = false
        FakeAudio.played.push(this)
        return Promise.resolve()
    }
    pause() { this.paused = true }
    finish() { this.onended?.() }
}

const playTest = (detail: TestAlarmDetail = {}) =>
    act(() => { window.dispatchEvent(new CustomEvent(TEST_ALARM_EVENT, { detail })) })

/** Lets every repetition end naturally and returns how many played. */
const playToEnd = () => {
    for (let i = 0; i < 20; i++) {
        const last = FakeAudio.played.at(-1)
        if (!last || last.paused) break
        act(() => last.finish())
    }
    return FakeAudio.played.length
}

beforeEach(() => {
    vi.stubGlobal('Audio', FakeAudio)
    vi.stubGlobal('Worker', class { postMessage() {} terminate() {} })
    FakeAudio.played = []
    useTimerStore.setState(useTimerStore.getInitialState())
})

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
})

describe('alarm test from settings', () => {
    it('plays the configured repeat count at the configured volume', () => {
        useTimerStore.getState().updateSettings({ alarmRepeatCount: 3, soundVolume: 0.3 })
        render(<TimerRunner />)
        playTest()
        expect(playToEnd()).toBe(3)
        expect(FakeAudio.played.every((a) => a.volume === 0.3)).toBe(true)
    })

    it('plays once when the repeat count is 1', () => {
        useTimerStore.getState().updateSettings({ alarmRepeatCount: 1 })
        render(<TimerRunner />)
        playTest()
        expect(playToEnd()).toBe(1)
    })

    it('lets the volume preview override the repeat count', () => {
        useTimerStore.getState().updateSettings({ alarmRepeatCount: 5 })
        render(<TimerRunner />)
        playTest({ repeat: 1 })
        expect(playToEnd()).toBe(1)
    })

    it('stops on a click and restarts cleanly when tested again', () => {
        useTimerStore.getState().updateSettings({ alarmRepeatCount: 3 })
        render(<TimerRunner />)
        playTest()
        act(() => { window.dispatchEvent(new Event('pointerdown')) })
        expect(FakeAudio.played[0].paused).toBe(true)
        act(() => FakeAudio.played[0].finish())
        expect(FakeAudio.played).toHaveLength(1)

        FakeAudio.played = []
        playTest()
        expect(playToEnd()).toBe(3)
    })
})
