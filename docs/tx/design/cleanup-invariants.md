# Clean-up invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

Runs leave folders behind on the machines of their workers, renders and caches pile up beside them, and git
worktrees outlive the branches they were made for. A disk that fills up stops every run on its machine. Removing
files is the one thing Factorify does that cannot be undone, so a clean-up must say what it will remove and why
before it removes anything, remove only what is safe, and keep a record that stays small whatever the disk holds.

## Goals

- Remove only what is safe: the folders of runs that are over, the contents of folders that config.toml lists, and git worktrees that git agrees are clean, pushed and merged.
- Plan first and write the plan down, then remove only what it names, each place checked again just before.
- Answers and records stay bounded: counts, bytes, reasons and a few short examples, never every path.
- Thresholds and policies are settings of config.toml with defaults, which the API can write too.
- Start by themselves on a schedule and while space is low, and tell a person of what needs them.

## Architecture

Related design docs: typed-workflow-invariants (how a clean-up run is carried out), task-dispatch-invariants
(how it reaches the worker of its machine).

- packages/cleanup: the two built-in workflows `factorify-disk-cleanup` and `factorify-worktree-cleanup`, the
  shapes of their inputs, plans and ends, and the pure rules: when space is low, what is chosen to free it, and
  how everything stays within its bounds.
- packages/config/src/cleanup-toml.ts: `[cleanup]`, `[[cleanup_paths]]` and `[[cleanup_worktrees]]`.
- packages/worker/src/cleanup: what the worker of a machine does for its clean-ups. `host.ts` takes the lock of
  the machine and asks the control plane about runs, and whether it may still remove; `inspect.ts` is a program of
  its own that looks at the disk and removes, so that a disk that hangs stops that program and never the worker.
- packages/application/src/workflows/cleanups: starting a clean-up, and the maintenance sweep that starts those
  that are due and writes down what each one that ended came to.
- packages/application/src/features/cleanups: `cleanups.get`, `cleanups.start`, the settings, and
  `cleanups.checkRuns` and `cleanups.checkRemoval`, which only the worker that holds a clean-up may ask.

## One clean-up
1. The control plane queues a run of the built-in factory, with the rules of config.toml that hold for the
   machine, for a worker that offers `machine:<host>`. One clean-up at a time works on a machine.
2. The step `plan` takes the lock of the machine, looks within `plan_minutes`, and keeps the plan in the journal.
3. Each step `apply-N` asks the control plane whether it may still remove, and with which rules, then removes a
   batch of at most 100 places that the plan names, after looking at each again.
4. The step `end` says what it came to, and a sweep writes that down as an event that outlasts the run.

## Data Model

- There is no table of clean-ups. A clean-up is a run of one of the two factories whose payload names its
  machine, the trigger and the rules, each rule with a fingerprint of what it says.
- `disk_cleanup_ended` and `worktree_cleanup_ended` events: what each clean-up came to, in counts and bytes. They
  are kept when the journal of the run is pruned, and are what `factorify diagnose` and `cleanups.get` read.
- On the machine: a file with the id of the machine and a lock beside the worker's own state, and a folder
  `.factorify-removing` in a root while a batch is under way there.

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-CLEAN-001 | A disk clean-up shall plan to remove a place only when nothing in it changed for the unchanged days of its rule, neither it nor the root nor any folder between them holds a file named KEEP or one of the keep markers of its rule, and no process has it or anything in it open or as its working folder. A marker is never a place itself. (places) | integration_test | packages/worker/src/cleanup/disk.test.ts |
| INV-CLEAN-002 | A root shall be refused, with why and without looking inside, when it is a link, not a folder, not there or a disk of its own, or when it really leads to a folder at the top of the disk, a system folder, a home folder or what is directly in one, a folder of keys, or a folder of Factorify's own or one that holds it, compared as they really are, so that a folder of its own named through a link counts too. (places) | integration_test | packages/worker/src/cleanup/disk.test.ts |
| INV-CLEAN-003 | Inside a git repository only what git ignores shall go, as the repository nearest to the place says, also when that is a folder between the root and the place. A place that holds anything that git tracks or does not ignore shall stay, and so shall one about which git cannot say, and one that holds a repository or a worktree of its own at any depth. (places) | integration_test | packages/worker/src/cleanup/disk.test.ts |
| INV-CLEAN-004 | A link shall never be followed. A place that holds anything but files, folders and links, such as a socket, a device or another disk, shall stay, and what lies in a root inside another root on the same machine shall go by the rule of that root alone, also where the outer rule reaches further down. (places) | integration_test | packages/worker/src/cleanup/disk.test.ts |
| INV-CLEAN-005 | A place shall go whole, and a link in it shall be removed as a link, leaving what it leads to. (removal) | integration_test | packages/worker/src/cleanup/disk.test.ts |
| INV-CLEAN-006 | Just before a place is removed it shall be looked at again, and one that changed, went or became open since it was planned shall stay. A folder that took the place of the planned one while it was looked at shall be put back, and nothing of it removed. When the open files of the machine cannot be listed, nothing shall be removed. (removal) | integration_test | packages/worker/src/cleanup/disk.test.ts |
| INV-CLEAN-007 | A place shall first be moved aside on the same disk, into a folder of the batch that only its owner can open, and removed from there. What a batch that was cut short left there shall be finished by the next clean-up of the root, and nothing of the clean-up's own shall stay behind. (removal) | integration_test | packages/worker/src/cleanup/disk.test.ts |
| INV-CLEAN-008 | A git worktree shall be removed only by `git worktree remove` without --force, when git status says it is clean, every ignored file in it is one that `ignored_may_go` names, every commit of its branch is on a branch of the remote, and the branch is merged by its last commit or by all of its changes, as `merged_by` says. It shall be older than `min_age_hours`, unchanged for `unchanged_days`, not locked, not open, in a folder that `inside` names when that is given, and as it was when planned. No branch shall be deleted, and git shall never be asked to prune. (worktrees) | integration_test | packages/worker/src/cleanup/worktrees.test.ts |
| INV-CLEAN-009 | The open files of a machine shall be known by path and by device and inode, from lsof or from /proc, and trusted only when the open files of the worker itself are among them. (places) | integration_test | packages/worker/src/cleanup/open-files.test.ts |
| INV-CLEAN-010 | What a clean-up answers and records shall stay bounded: counts, bytes and reasons, at most 500 places in a plan, at most three examples of 300 characters for each reason, and a whole plan of at most 200,000 characters. What is too long to be named exactly stays, and what does not fit is counted and left for the next clean-up. (records) | integration_test | packages/cleanup/src/bounds.test.ts |
| INV-CLEAN-011 | The folder of a run shall go only when the control plane says that the run and its whole tree are over, or that it knows no run of that name, also when case is ignored. It is asked again just before removal, so a folder whose run started again since the plan stays, and about at most 2,000 runs at a time. Only the worker that holds the clean-up may ask, while no person has stopped it. (runs) | integration_test | packages/worker/src/cleanup/host.test.ts |
| INV-CLEAN-012 | Space shall be low below the smaller of `min_free_gb` and `min_free_pct` of the disk, and never when the disk could not be measured or `min_free_gb` is 0. What a rule lets go sooner only while space is low shall be removed only then, the longest unchanged first, until the smaller of the two targets is free. (space) | integration_test | packages/cleanup/src/bounds.test.ts |
| INV-CLEAN-013 | The control plane shall start a clean-up of the disk of each machine whose worker can clean it up every `every_hours`, and while space is low every `low_space_every_minutes`, at most `low_space_passes` in a row and only while `remove = "always"`. It shall clean up worktrees every `worktrees_every_hours` on a machine that a rule holds for. One clean-up at a time shall work on a machine, of either kind. A disk that could not be measured goes by the schedule alone, and a last clean-up dated later than now holds nothing back. (schedule) | integration_test | packages/application/src/workflows/cleanups/sweep.test.ts |
| INV-CLEAN-014 | What each clean-up that ended came to shall be written down once, as a `disk_cleanup_ended` or `worktree_cleanup_ended` event. A person shall be told when it did not finish, removed nothing because it was refused, could not remove everything, only planned with a new rule or could not look with one, or only planned while space was low and only a person may let it go, at most once in 12 hours for the same trouble with a machine. One that a person stopped needs nobody. (records) | integration_test | packages/application/src/workflows/cleanups/sweep.test.ts |
| INV-CLEAN-015 | Every setting of clean-up shall have a default and be kept within its range, with a warning at its line. A path or a repository whose root is the top of a disk, a home folder, relative, or holds `..`, a variable or a pattern, or that names no machine, shall do nothing, with a warning that says why. (settings) | integration_test | packages/config/src/cleanup-toml.test.ts |
| INV-CLEAN-016 | One clean-up at a time shall work on a machine, by a lock that is taken over only when its process is gone, it is older than three hours, or it has had no owner for a minute. A plan shall be carried out only on the machine that made it, known by an id that is kept on the machine. (safety) | integration_test | packages/worker/src/cleanup/host.test.ts |
| INV-CLEAN-017 | A rule that no clean-up of the machine that passed has looked with yet shall only be planned by a clean-up that started by itself, so that a person sees what it would remove first. One whose plan or rule was refused has not looked with it. One that a person asked for uses it at once. (safety) | integration_test | packages/worker/src/cleanup/host.test.ts |
| INV-CLEAN-018 | A clean-up shall remove what it plans only as far as `remove` lets it: always, only when a person asks with apply, or never. While it is "never", a request with apply shall be refused. Before each batch the control plane shall be asked again: once `remove` no longer lets it, nothing more shall be removed, and what a rule that changed or went since it started planned shall stay. A clean-up shall never be resumed or forked. (safety) | integration_test | packages/application/src/features/cleanups/use-cases.test.ts |
| INV-CLEAN-019 | `factorify diagnose` shall warn of each machine on which space is low, say when its last clean-up ended and what that freed, and what to do when clean-ups cannot help. It shall say when the last clean-up removed nothing or did not finish, and when none ended for more than twice `every_hours`. (records) | integration_test | packages/application/src/workflows/diagnosis/cleanups.test.ts |
| INV-CLEAN-020 | A clean-up shall write its plan down as a step before it removes anything, and remove only what the plan names, in batches of at most 100 that are each written down. On any other machine its step shall fail without removing, and name the machine that it needs. When it may not remove, or its plan was refused, it only says what it would remove. (removal) | integration_test | packages/cleanup/src/cleanup.test.ts |
| INV-CLEAN-021 | The API shall write the settings of clean-up to config.toml, with defaults for what is left out, and refuse what config.toml would not take as it is before anything is written. (settings) | integration_test | packages/application/src/features/cleanups/use-cases.test.ts |
| INV-CLEAN-022 | Writing a setting of clean-up shall change only its own lines of config.toml, and add, change or take out a path or a repository by its name, leaving the rest of the file as it was. What is written counts at once. (settings) | integration_test | packages/config/src/cleanup-toml.test.ts |
| INV-CLEAN-023 | A clean-up shall plan and remove nothing while the clock of its machine is more than 10 minutes off the control plane's, which it asks when it plans and before each batch: the age of every file is told by that clock. (safety) | integration_test | packages/worker/src/cleanup/host.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | The worker stops in the middle of a batch: what was moved aside stays in `.factorify-removing` of its root, out of the way, and the next clean-up of the root finishes it (INV-CLEAN-007). | - |
| - | A disk hangs: the program that looks and removes is stopped after its time, and the step fails without having removed more than its batches recorded (INV-CLEAN-020). | - |
| - | The control plane cannot be reached: no folder of a run goes, since nobody can say that its run is over (INV-CLEAN-011). | - |
| - | Two control planes on one database sweep at once: the one whose transaction comes second finds the end written down already (INV-CLEAN-014). | - |
| - | A worker that died held the lock of its machine: the next clean-up takes it over once its process is gone (INV-CLEAN-016). | - |
| - | The clock of a machine is off: it plans nothing and its batches fail without removing, until the clock is right (INV-CLEAN-023). | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | Two machines whose workers give the same host name: the plan of one is refused on the other, by the id kept on each machine. |
| - | A run whose id differs from another's only in case: on a disk that ignores case they share a folder, which stays while either is open. |
| - | Hard links: a file with more than one name is not counted in what a place frees, since another of its names may keep it. |
| - | A worker that cannot say how large its disk is: its machine is held to `min_free_gb` alone. |
| - | `remove` or a rule changes while a clean-up is under way: its next batch removes nothing that it no longer may, and what a rule that changed or went planned stays (INV-CLEAN-018). |
| - | A root holds projects that are repositories of their own: git is asked in each of them, not where the root is (INV-CLEAN-003). |

## Retention

Clean-up runs follow the retention of all runs. The events that say what each one came to are kept for ever.

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-CLEAN-NNN` comment on the line above its
`it(...)`.

What the worker does is tested on temporary folders, with real git repositories and the real program that looks
and removes. Nothing outside those folders is ever touched. The workflows are tested with the SDK's own test
runner, and the control plane on a real SQLite database with a config.toml of its own.
