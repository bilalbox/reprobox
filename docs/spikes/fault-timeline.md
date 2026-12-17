# Spike: a timed outage on one Sandbox link

Status: experiment only (plan 016). No production code. The prototype is test-only: `tests/spikes/fault-timeline.mjs` and `tests/spikes/fault-timeline.test.mjs`.

## Question for the developer

After a three-second outage, when does the client send its first retry, and does the server reply?

At the moment you have to toggle **Link Up** in the middle of a request and remember when you did it. A timed outage makes it possible to rerun the same fault and line the recovery up against packet time.

## The single-link control

The control sits in the existing selected-link inspector, next to Link Up, latency, jitter, drop, MTU and Tap Link.

```text
node-1 ↔ node-2   VLAN 1   eth0                      Tap: on
Timed outage      Start after [ 5 ] s   Down for [ 3 ] s
                  [ Run outage ]   [ Stop ]   [ Run again ]
Status (live region): "Outage scheduled: link goes down in 5 s"
```

- **Run outage** captures the link's current five settings as the **baseline**: link state, latency, jitter, loss and MTU. It then schedules the outage on the worker. It is disabled when the link is already down, or when either field is not a whole number of milliseconds. The delay may be zero; the duration must be positive.
- **Stop** stays available for the whole run.
  - Before the fault, Stop cancels the run and the link never goes down.
  - During the fault, Stop restores the baseline exactly once.
  - Stop pressed at the exact instant the link was due to go down still wins: the outage is never applied.
- **Run again** reuses the delay and duration with a fresh run ID. It captures the link's *current* settings as the new baseline, so edits made between runs are respected.
- While a run is active, only edits to this edge are disabled, and every edit control states why. Other links stay editable.
- Every control is a native button or number input, so it can be operated from the keyboard. The live region announces each state change in words: scheduled, down, restored, missed, stopped, window ended, link removed. No state is conveyed by color alone.

### Packet event strip

Markers sit on the same absolute worker time axis as packets. They are drawn above the packet rows, never inserted among them. That way a silent outage is still visible, and exported PCAPNG files contain only real frames.

```text
time (s)  0          5            8                 13
markers   ▶ start    ▼ DOWN       ▲ RESTORED        ■ window end
          |..........|            |.................|
packets   ● ● ● ●  ● ●  (none)    ●   ● ● ●  ● ●
                                  ↑ first observed frame after restoration: +0.42 s
```

- Each marker shows its scheduled time and its observed time. When they differ, the marker shows the skew, for example `DOWN +1.20 s late`.
- A **missed** interval appears as a hatched band labeled `missed: woke after the outage ended`. No link change is made for it.
- The measurement is labeled **first observed frame after restoration**. If no frame arrives before the window ends, the strip reads **no observed recovery**. The switch discards frames before capture, so a missing frame does not prove the guest never tried to send one.

## Timing authority: worker clock, not React timers

The switch worker already owns forwarding and the capture clock (`nowUs()`), so it owns the schedule too.

| | Switch worker clock | React timers in the page |
|---|---|---|
| Same clock as packet timestamps | Yes | No: the main thread is offset from the worker |
| Checked when a frame is evaluated | Yes: reconcile runs before every frame | No |
| Throttled in a background tab | Less: worker timers are still clamped, but no render work competes with them | Yes, heavily |
| Delayed by React rendering or garbage collection | No | Yes |

The scheduler compares the clock against absolute deadlines on every wake *and* before policy evaluation for each frame. A late start shortens the outage, and the outage is never extended to compensate. React only renders the markers that the worker reports.

## User task for evaluation

Within a single Sandbox session, compare two reconnect strategies against the same outage:

1. Start a client loop on node-1 against node-2: `curl --retry 5` in one run, then a fixed-sleep retry loop in the next.
2. Select the link, tap it, set a 5 s delay and a 3 s outage, and press **Run outage**.
3. Press **Run again** for the second strategy.
4. For each run, answer: how long after **RESTORED** did the first frame appear, and did the server reply?

The task succeeds if the developer answers both questions from the strip alone, without notes or a stopwatch. They must also say whether the gap was scheduled downtime or recovery time.

## Results

These are aggregate results from `node --test tests/spikes/fault-timeline.test.mjs`. That run uses the real `l2-switch` worker module through `tests/fixtures/switch.mjs`, a deterministic microsecond clock, and two direct links: A–B on VLAN 1 and C–D on VLAN 2.

- **Expected trace: matched exactly.** One numbered frame was sent in each direction on A–B, plus one control frame on C–D, at 0, 4,999, 5,000, 7,999, 8,000 and 13,000 ms. A–B delivered **8 of 12** frames and C–D delivered **6 of 6**. There was one event per effective transition: started, down at 5,000 ms, restored at 8,000 ms and window ended at 13,000 ms. Each event's scheduled time equaled its observed time.
- **Atomic endpoints:** both endpoints receive the `set-impairment` request in the same synchronous turn, so no frame saw a half-applied change. The STOP condition about atomic updates therefore does not apply in the simulation.
- **Cancellation**, all passing:
  - Stop before the fault: no change to the link.
  - Stop at the same instant as the down deadline: no change to the link.
  - Stop during the fault: the baseline is restored exactly once, and a second Stop does nothing.
  - No orphaned timers remain after any test.
- **Late timers**, all passing:
  - A wake 1.2 s late within the fault: the skew is recorded, and the link is still restored at 8,000 ms.
  - A wake after the outage ended: recorded as `missed`, with no late outage.
  - A wake 60 s late: ends the run in one reconcile.
  - A clock jump past the restore time: the reconcile run before the next frame restores the link before that frame is evaluated.
- **Edge lifetime:**
  - Deleting the edge during the fault invalidates the run.
  - A recreated edge with the same ID and VLAN, configured with MTU 1400, keeps its own settings. Nothing is restored into it.
  - Clearing the capture drops markers but leaves the link down until the scheduled restore.
- **Run again:** a fresh run ID with a non-default baseline (MTU 1200) restored all five fields, and a stale wake callback from the previous run had no effect.
- **In-flight frames:** with 200 ms of latency, a frame admitted before the link went down was still delivered during the outage. See the limitations below.
- **Event records** contain only `runId`, `edgeId`, `kind`, `scheduledUs` and `observedUs`. They carry no packet or key data.

## What the fake clock cannot prove

- **Real timer skew.** Real wake latency in a busy foreground tab, or in a throttled background tab, is unmeasured. The tests inject delays; they do not observe them.
- **In-flight delayed frames.** The trace used zero latency. A separate test, `observed: a frame already delayed…`, shows how the current switch behaves when latency is nonzero. A frame admitted with 200 ms latency just before the link goes down is still delivered during the outage, while new frames are dropped. Delayed sends are invalidated by link removal, not by the link going down. Whether "down" should also drop frames already in flight is an open semantic question.
- **Guest behavior.** The tests say nothing about how the guest TCP stack or application retries. An identical schedule cannot promise identical network outcomes or the same guest CPU progress.
- **The integration hook.** Calling reconcile before each frame is modeled in the test harness. The production switch has no such hook yet, and adding one is production work outside this spike.
- **Comprehension.** No developer has looked at the sketch yet.

## Verdict

Verdict REVISE

The simulation meets two of the three conditions in the decision rule: the exact trace passes, and cancellation leaves every link in its expected state. The third condition is not met yet: a developer must be able to tell scheduled downtime from recovery time in the sketch. Two timing semantics also need a decision first: frames already in flight when the link goes down, and whether Stop should win at the boundary. A passing simulation is not a product decision.

## Next smallest experiment

1. Show this sketch, with the strip filled in from two recorded runs, to one or two developers, and ask the user-task questions.
   - **Success signal:** they answer both questions correctly from the strip, and can say which part of the gap was scheduled downtime and which was recovery time.
2. If that passes, build a throwaway browser prototype behind a development-only flag:
   - Scheduler in the switch worker, with reconcile before each frame.
   - One link.
   - Markers in PacketInspector.
   - Measure actual wake skew in a foreground tab and a background tab.

## Remaining questions

- Should "down" drop frames already scheduled for delayed delivery?
- Do developers need the outage triggered by a packet or request rather than by a timer? This is deferred until the single-link workflow proves useful.
- Is a five-second observation window long enough for typical retry backoff?
- Does the existing manual toggle answer the same question just as reliably? If it does, drop the idea.
