# Process cleanup on macOS is best-effort

## Context

macOS hides the environment of Apple's own programs, so the job marker cannot be read from them. If a process starts one detached and exits before the extension sees it, the program cannot be linked to the job.

## Decision

Accept this limit. Do not add kqueue or other tracking.

## Consequences

Such a program can keep running after an abort or session shutdown.
