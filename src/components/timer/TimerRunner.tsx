'use client'

import { useCallback, useEffect, useRef } from 'react'
import {
    useTimerStore,
    isSessionInProgress,
    HYPERFOCUS_IDLE_WARNING_MS,
    HYPERFOCUS_IDLE_GRACE_MS,
} from '@/stores/timerStore'
import { formatClock } from '@/lib/utils'
import { ALARM_FILES, TEST_ALARM_EVENT, type AppSettings, type TestAlarmDetail } from '@/types'

// Android only allows notification permission prompts after a gesture.
function requestNotificationPermission() {
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission()
    }
}

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'focus'] as const
// Activity only needs minute precision; avoid rewriting storage on every keystroke.
const ACTIVITY_THROTTLE_MS = 15000
// A phase noticed this long after it ended rings once instead of repeating.
const LATE_COMPLETION_MS = 5000
// Focus/visibility events this soon after an alarm started are the ones that
// started it, not the user acknowledging it.
const ALARM_SAME_EVENT_MS = 250
const ALARM_FADE_S = 0.08

function showTimerNotification(mode: string) {
    showNotification(
        mode === 'focus' ? '⏰ Pomodoro finished!' : '☕ Break is over!',
        mode === 'focus' ? 'Time for a break!' : 'Time to focus!',
    )
}

function showNotification(title: string, body: string) {
    if (typeof window === 'undefined' || !('Notification' in window) || Notification.permission !== 'granted') return

    const options: NotificationOptions = {
        body,
        icon: '/icon-192.png',
        tag: 'pomolock-timer', // Replaces previous notification
        requireInteraction: true, // Stays until user clicks
    }

    try {
        const notification = new Notification(title, options)

        notification.onclick = () => {
            window.focus()
            notification.close()
        }
    } catch {
        // Android has no Notification constructor; only the service worker can notify.
        navigator.serviceWorker?.ready
            .then((registration) => registration.showNotification(title, options))
            .catch(() => {})
    }
}

export function TimerRunner() {
    const status = useTimerStore((s) => s.status)
    const mode = useTimerStore((s) => s.mode)
    const secondsRemaining = useTimerStore((s) => s.secondsRemaining)
    const hyperfocusSeconds = useTimerStore((s) => s.hyperfocusSeconds)
    const clock = useTimerStore((s) => s.clock)

    // Settings
    const showTimerInTitle = useTimerStore((s) => s.settings.showTimerInTitle ?? true)

    const audioRef = useRef<HTMLAudioElement | null>(null)
    const alarmCancelledRef = useRef(false)
    const alarmStartedAtRef = useRef(0)
    // The Web Audio repetition currently playing, so stopAlarm can cut it.
    const playingRef = useRef<{ source: AudioBufferSourceNode; gain: GainNode } | null>(null)
    // Web Audio API context + pre-decoded buffers for background-tab playback
    const audioCtxRef = useRef<AudioContext | null>(null)
    const audioBuffersRef = useRef<Record<string, AudioBuffer>>({})
    const keepAliveRef = useRef<number | null>(null)

    // Initialize AudioContext on first user interaction & pre-fetch audio buffers
    useEffect(() => {
        const initAudioContext = async () => {
            if (audioCtxRef.current) return
            const ctx = new AudioContext()
            audioCtxRef.current = ctx

            // Pre-fetch and decode audio files
            for (const file of Object.values(ALARM_FILES)) {
                try {
                    const response = await fetch(file)
                    const arrayBuffer = await response.arrayBuffer()
                    const audioBuffer = await ctx.decodeAudioData(arrayBuffer)
                    audioBuffersRef.current[file] = audioBuffer
                } catch { /* silently ignore if fetch fails */ }
            }
        }

        // Initialize on first click/keypress (required by browsers)
        const handler = () => {
            initAudioContext()
            requestNotificationPermission()
            window.removeEventListener('click', handler)
            window.removeEventListener('keydown', handler)
        }
        window.addEventListener('click', handler)
        window.addEventListener('keydown', handler)

        return () => {
            window.removeEventListener('click', handler)
            window.removeEventListener('keydown', handler)
        }
    }, [])

    // Keep AudioContext alive when timer is running (prevents browser suspension)
    useEffect(() => {
        if ((status === 'running' || status === 'hyperfocus') && audioCtxRef.current) {
            // Play a silent pulse every 25s to keep AudioContext active
            const ping = () => {
                const ctx = audioCtxRef.current
                if (!ctx || ctx.state === 'closed') return
                if (ctx.state === 'suspended') ctx.resume()
                const osc = ctx.createOscillator()
                const gain = ctx.createGain()
                gain.gain.value = 0 // silent
                osc.connect(gain)
                gain.connect(ctx.destination)
                osc.start()
                osc.stop(ctx.currentTime + 0.01)
            }
            ping()
            keepAliveRef.current = window.setInterval(ping, 25000)
            return () => {
                if (keepAliveRef.current) clearInterval(keepAliveRef.current)
            }
        } else {
            if (keepAliveRef.current) {
                clearInterval(keepAliveRef.current)
                keepAliveRef.current = null
            }
        }
    }, [status])

    // Helper to play alarm sound (Web Audio API — works in background tabs).
    // Repeats only play while nobody has acknowledged the alarm: any interaction
    // or returning to the tab calls stopAlarm, which cuts the sound immediately.
    const playAlarm = useCallback((settings: Pick<AppSettings, 'alarmSound' | 'soundVolume' | 'alarmRepeatCount'>) => {
        try {
            const repeat = settings.alarmRepeatCount || 1
            const soundFile = ALARM_FILES[settings.alarmSound] ?? ALARM_FILES.bip
            alarmCancelledRef.current = false
            alarmStartedAtRef.current = Date.now()

            const ctx = audioCtxRef.current
            const buffer = audioBuffersRef.current[soundFile]

            // Fallback to HTML Audio if Web Audio API isn't available
            if (!ctx || !buffer) {
                const playOnce = (index: number) => {
                    if (index >= repeat || alarmCancelledRef.current) return
                    const audio = new Audio(soundFile)
                    audio.volume = settings.soundVolume
                    audioRef.current = audio
                    audio.play().catch(() => {})
                    audio.onended = () => {
                        audioRef.current = null
                        playOnce(index + 1)
                    }
                }
                playOnce(0)
                return
            }

            // Resume context if suspended
            if (ctx.state === 'suspended') ctx.resume()

            const playOnce = (index: number) => {
                if (index >= repeat || alarmCancelledRef.current) return
                const source = ctx.createBufferSource()
                const gainNode = ctx.createGain()
                source.buffer = buffer
                gainNode.gain.value = settings.soundVolume
                source.connect(gainNode)
                gainNode.connect(ctx.destination)
                source.onended = () => {
                    if (playingRef.current?.source === source) playingRef.current = null
                    playOnce(index + 1)
                }
                playingRef.current = { source, gain: gainNode }
                source.start()
            }
            playOnce(0)
        } catch (e) {
            console.error("Audio playback failed", e)
        }
    }, [])

    // Helper to stop alarm: cancels pending repeats and cuts what is playing.
    const stopAlarm = useCallback(() => {
        alarmCancelledRef.current = true
        if (audioRef.current) {
            try {
                audioRef.current.pause()
                audioRef.current.currentTime = 0
            } catch { /* ignore */ }
            audioRef.current = null
        }
        const playing = playingRef.current
        const ctx = audioCtxRef.current
        if (playing && ctx) {
            playingRef.current = null
            try {
                // Short fade so the cut does not click.
                const now = ctx.currentTime
                playing.source.onended = null
                playing.gain.gain.cancelScheduledValues(now)
                playing.gain.gain.setValueAtTime(playing.gain.gain.value, now)
                playing.gain.gain.linearRampToValueAtTime(0, now + ALARM_FADE_S)
                playing.source.stop(now + ALARM_FADE_S)
            } catch { /* already stopped */ }
        }
    }, [])

    // Interacting with the page or coming back to it means the alarm was seen.
    // pointerdown fires before the window's focus event, so a click that brings
    // the page forward cannot start an alarm and then be ignored.
    useEffect(() => {
        const isPlaying = () => audioRef.current !== null || playingRef.current !== null
        const onInteraction = () => {
            if (isPlaying()) stopAlarm()
        }
        // Focus and visibility also trigger the completion check; ignore them
        // when they are the very event that just started this alarm.
        const onReturn = () => {
            if (document.visibilityState !== 'visible' || !isPlaying()) return
            if (Date.now() - alarmStartedAtRef.current < ALARM_SAME_EVENT_MS) return
            stopAlarm()
        }
        const interactions = ['pointerdown', 'keydown', 'touchstart'] as const
        for (const type of interactions) window.addEventListener(type, onInteraction, { passive: true })
        window.addEventListener('focus', onReturn)
        document.addEventListener('visibilitychange', onReturn)
        return () => {
            for (const type of interactions) window.removeEventListener(type, onInteraction)
            window.removeEventListener('focus', onReturn)
            document.removeEventListener('visibilitychange', onReturn)
        }
    }, [stopAlarm])

    // Listen for explicit "stop alarm" from UI components (e.g. ModeSelector)
    useEffect(() => {
        const handler = () => stopAlarm()
        window.addEventListener('pomodoro-stop-alarm', handler)
        return () => window.removeEventListener('pomodoro-stop-alarm', handler)
    }, [stopAlarm])

    // The settings' test button and volume slider preview the real alarm.
    useEffect(() => {
        const handler = (event: Event) => {
            const { repeat } = (event as CustomEvent<TestAlarmDetail>).detail ?? {}
            const { settings } = useTimerStore.getState()
            stopAlarm()
            playAlarm(repeat ? { ...settings, alarmRepeatCount: repeat } : settings)
        }
        window.addEventListener(TEST_ALARM_EVENT, handler)
        return () => window.removeEventListener(TEST_ALARM_EVENT, handler)
    }, [playAlarm, stopAlarm])

    // Preserve alarm cancellation when the user resumes or starts a timer.
    useEffect(() => {
        if (status === 'running' || status === 'hyperfocus') stopAlarm()
    }, [status, stopAlarm])

    // Ask before closing or reloading the page during a session. Browsers show
    // their own "Leave site?" dialog and ignore custom text; the timer itself
    // survives either way, since its clock is saved.
    useEffect(() => {
        if (!isSessionInProgress(status)) return
        const handler = (event: BeforeUnloadEvent) => {
            event.preventDefault()
            // Older browsers only show the dialog when returnValue is set.
            event.returnValue = ''
        }
        window.addEventListener('beforeunload', handler)
        return () => window.removeEventListener('beforeunload', handler)
    }, [status])

    // Closing the page saves the time studied so far; opening one decides whether
    // that session resumes or already ended. Declared before the clock's refresh
    // effect, so a session ended here is not completed there on the same mount.
    useEffect(() => {
        const onPageHide = () => useTimerStore.getState().markPageClosed()
        const onPageShow = () => useTimerStore.getState().settleClosedPage()
        window.addEventListener('pagehide', onPageHide)
        window.addEventListener('pageshow', onPageShow)
        onPageShow()
        return () => {
            window.removeEventListener('pagehide', onPageHide)
            window.removeEventListener('pageshow', onPageShow)
        }
    }, [])

    // Other tabs write the same storage key; adopt their state so tabs never
    // overwrite each other's sessions or finish the same phase twice.
    useEffect(() => {
        const handler = async (event: StorageEvent) => {
            if (event.key === useTimerStore.persist.getOptions().name) {
                await useTimerStore.persist.rehydrate()
                // Another tab closed, but this one is still showing the timer.
                useTimerStore.getState().clearPageClosed()
            }
        }
        window.addEventListener('storage', handler)
        return () => window.removeEventListener('storage', handler)
    }, [])

    // Record interaction while a session is open; hyperfocus overtime relies on it.
    useEffect(() => {
        if (status === 'idle') return

        const handler = () => {
            const { lastActivityAt, markActivity } = useTimerStore.getState()
            if (lastActivityAt !== null && Date.now() - lastActivityAt < ACTIVITY_THROTTLE_MS) return
            markActivity()
        }
        const onVisible = () => {
            if (document.visibilityState === 'visible') handler()
        }
        for (const type of ACTIVITY_EVENTS) window.addEventListener(type, handler, { passive: true })
        document.addEventListener('visibilitychange', onVisible)
        return () => {
            for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, handler)
            document.removeEventListener('visibilitychange', onVisible)
        }
    }, [status])

    // Ask once per quiet stretch whether the user is still there.
    const warnedForRef = useRef<number | null>(null)

    // Worker messages are wake-ups, never seconds. Reconcile immediately on
    // resume/reload, and use one completion path for foreground and background.
    useEffect(() => {
        if (status !== 'running' && status !== 'hyperfocus') return

        const refresh = () => {
            const before = useTimerStore.getState()
            // Ignore queued messages from a previous phase or paused interval.
            if (before.clock !== clock || before.status !== status || before.mode !== mode) return
            before.tick()
            const state = useTimerStore.getState()

            if (before.status === 'hyperfocus' && state.status === 'paused') {
                showNotification('🧠 Hyperfocus paused', 'No activity for a while. Time after the warning was not counted.')
                return
            }
            if (
                state.status === 'hyperfocus' &&
                state.lastActivityAt !== null &&
                Date.now() - state.lastActivityAt >= HYPERFOCUS_IDLE_WARNING_MS &&
                warnedForRef.current !== state.lastActivityAt
            ) {
                warnedForRef.current = state.lastActivityAt
                showNotification(
                    '🧠 Still studying?',
                    `Hyperfocus pauses in ${HYPERFOCUS_IDLE_GRACE_MS / 60000} minutes without activity.`,
                )
                if (state.settings.soundEnabled) playAlarm({ ...state.settings, alarmRepeatCount: 1 })
            }

            if (state.status !== 'running' || state.secondsRemaining > 0) return

            // How long ago the phase really ended. A large gap means the end was
            // only noticed now (throttled background tab, page reopened), usually
            // as the user comes back and is already looking at it.
            const endedAt = before.clock ? before.clock.anchoredAt + before.clock.remainingMs : Date.now()
            const detectedLate = Date.now() - endedAt > LATE_COMPLETION_MS

            const { settings, hyperfocusEnabled } = state
            // Transition synchronously so another wake-up cannot complete twice.
            // Hyperfocus keeps the session going silently: no alarm, no notification.
            if (state.mode === 'focus' && hyperfocusEnabled) {
                state.enterHyperfocus()
                return
            }
            state.complete()
            if (!document.hasFocus()) showTimerNotification(state.mode)
            // A late end plays the sound once instead of repeating it.
            if (settings.soundEnabled) playAlarm(detectedLate ? { ...settings, alarmRepeatCount: 1 } : settings)
        }

        let worker: Worker | null = null
        let fallback: number | undefined
        const startFallback = () => {
            worker?.terminate()
            worker = null
            if (fallback === undefined) fallback = window.setInterval(refresh, 1000)
        }
        try {
            worker = new Worker('/timerWorker.js')
            worker.onmessage = (event) => {
                if (event.data.type === 'tick') refresh()
            }
            worker.onerror = startFallback
            worker.postMessage({ type: 'start' })
        } catch {
            startFallback()
        }

        window.addEventListener('focus', refresh)
        window.addEventListener('pageshow', refresh)
        document.addEventListener('visibilitychange', refresh)
        refresh()
        return () => {
            worker?.terminate()
            if (fallback !== undefined) window.clearInterval(fallback)
            window.removeEventListener('focus', refresh)
            window.removeEventListener('pageshow', refresh)
            document.removeEventListener('visibilitychange', refresh)
        }
    }, [status, mode, clock, playAlarm])

    // Update Page Title
    useEffect(() => {
        if (!showTimerInTitle) {
            document.title = 'PomoLock'
            return
        }

        let title = 'PomoLock'
        if (status === 'running' || status === 'paused') {
            title = `(${formatClock(secondsRemaining)}) ${mode === 'focus' ? 'PomoLock' : 'Break'}`
        } else if (status === 'hyperfocus') {
            title = `(Hyper: ${formatClock(hyperfocusSeconds)}) PomoLock`
        }

        document.title = title
    }, [secondsRemaining, hyperfocusSeconds, status, mode, showTimerInTitle])

    return null
}
