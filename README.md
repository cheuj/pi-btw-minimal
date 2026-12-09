# pi-btw-minimal

A single `/btw` side-question command for [pi](https://github.com/earendil-works/pi), modeled after OpenCode's `/btw`.

Ask a quick question about the conversation so far. The answer uses the session's context and your current model, streams into a dismissible overlay dialog, and is **never added to the conversation** — it does not affect later prompts.

## Why this exists

[pi-btw](https://github.com/dbachelder/pi-btw) is a full side-conversation system: real pi sub-sessions with `read`/`bash`/`edit`/`write` tool access, plus `/side`, `/btw:tangent`, and `/btw:ask` variants. This extension is the minimal version:

- **ONE command:** `/btw <question>`. No aliases, no variants, no sub-sessions.
- **NO tools:** the model answers from a transcript only. It cannot read files, run commands, or take any action.
- **ZERO footprint:** the answer never touches the session.

## Install

```bash
pi install git:github.com/cheung-git/pi-btw-minimal
```

Then `/reload` in a running pi, or start pi.

Or just copy `extensions/btw.ts` into `~/.pi/agent/extensions/`.

> If another `/btw` extension is installed, remove it first — pi keeps duplicate command names and assigns numeric suffixes (`/btw:1`, `/btw:2`):
>
> ```bash
> pi remove npm:pi-btw
> ```

## Usage

```text
/btw why did the test in step 2 fail?
```

The answer streams into a floating dialog rendered with your current model:

| Key | Action |
| --- | --- |
| `Enter` / `Esc` / `Ctrl+C` | Close (aborts the request if still streaming) |
| `c` | Copy the full answer to the clipboard |
| `Up` / `Down` | Scroll one line |
| `PageUp` / `PageDown` | Scroll a page |

## Keeping side questions cheap

The conversation is flattened into a compact transcript before being sent:

- capped at ~24K characters total (head and tail kept, middle trimmed)
- tool results truncated to 600 chars each
- tool call arguments truncated to 200 chars each

So a side question won't blow up your context or token bill, even in a long session.

## License

MIT
