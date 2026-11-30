# Video agents

An agent turns a short brief into a steady flow of short vertical videos. You describe the channel once (what it is about, who it is for, how often to post, which accounts), and the agent:

1. **Plans** each video with Claude (Claude Opus 5.5 by default): the angle, 4–9 scenes, timing, a colour palette, one keyword per scene, an editing intensity, and a caption for every platform. It reads what happened to its earlier videos (approved, rejected with your note, views so far) so it does not repeat itself and learns what you like.
2. **Renders** the plan into a 1080×1920 MP4 on your server (15–45 seconds of animated text: titles, numbers, lists, quotes, a closing line, with a progress bar). The file goes to the media library like any upload.
3. **Schedules** a post at your next free posting slot, waiting for review.
4. **Asks you.** You get an alert, and an email if email is set up, with a one-tap review link. Open it on your phone, watch the video and either approve it, ask for changes, or reject it. You don't need to sign in.
5. **Publishes** at the scheduled time once approved, through the normal scheduler (retries, crash recovery, alerts).

## Review modes

| Mode | What happens |
| --- | --- |
| `required` (default) | Nothing goes out until a person approves it. |
| `auto_after` | Approved automatically after N hours (1–168) unless someone rejects it or asks for changes first. The post is scheduled after that window. |
| `none` | Published at the slot without review. Use only for channels where that is acceptable. |

**Request changes** sends your note back to the agent. It plans a new version that keeps what worked, renders it again and sends you a new link (up to 3 revisions). **Reject** removes the post and the video, and your note becomes part of the agent's memory for later videos.

## Setup

Agents need two things on the server:

- `ANTHROPIC_API_KEY`: a Claude API key. Each video is one Claude request (two or three if you ask for changes). With the default model (`claude-opus-5-5`) that is usually a few cents per video. Every run's cost is shown in the app, and each agent has a monthly budget (default $10). When the budget is used up, the agent stops starting runs until next month.
- `FFMPEG_PATH`: an ffmpeg built with **libass** (the `subtitles` filter) and **libx264**. Most distribution packages qualify (`apt install ffmpeg`). Rendering takes about real time or less on a small VPS. Check with `ffmpeg -filters | grep subtitles`.

Optional:

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_MODEL` | `claude-opus-5-5` | Claude model used for planning. |
| `VIDEO_FONT` | `DejaVu Sans` | Font family for the video text (any font fontconfig can find). |
| `VIDEO_FONTS_DIR` | | Extra directory of font files for the renderer. |
| `AGENT_TICK_SECONDS` | `60` | How often due agents are checked (Node). |
| `AGENT_TIMEOUT_SECONDS` | `600` | Timeout of one Claude request. |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | For testing against a fake server. |

**Cloudflare Workers** can plan videos (the cron runs agents every minute) but cannot render them, because Workers has no ffmpeg. Use the Node build for agents.

**Cloudflare Access:** add `/review/*` to the Access application's **Bypass** paths, like `/m/*` and `/api/*`, so review links work without an Access sign-in. The link itself is the credential: it is signed with your `TOKEN_ENC_KEY`, tied to one version of one video, and expires after 7 days. Opening it only shows the video. Deciding needs a button press (a same-origin form post), so email link scanners that prefetch links cannot approve anything. Anyone you forward the link to can decide on that video, so treat it like the email it came in.

## Web UI

**Agents** in the sidebar lists your agents, how many videos wait for review, and this month's spend. Videos waiting for review appear at the top with the player and the three buttons. Each agent's page shows its brief, settings and full history, including notes and costs. Agent posts also appear in the calendar and the posts list like any other post.

## API, MCP and CLI

| Operation | What it does |
| --- | --- |
| `list_agents`, `get_agent` | Agents, spend, recent runs, review links. |
| `create_agent`, `update_agent`, `delete_agent` | Manage agents (`admin` scope; not for approval-mode keys). |
| `run_agent_now` | Make a video now instead of waiting for the cadence. |
| `list_agent_runs`, `get_agent_run` | Runs with their plan, video, post and cost. `state=review` lists what waits for you. |
| `review_agent_run` | `approve`, `changes` (with a note) or `reject`. Approval-mode keys cannot review. |

```sh
node bin/postlite.js call create_agent '{"name":"Money tips","brief":"Practical money tips for students...","account_ids":["<youtube id>","<instagram id>"],"per_week":3}'
node bin/postlite.js call list_agent_runs '{"state":"review"}'
node bin/postlite.js call review_agent_run '{"run_id":"<id>","action":"changes","note":"Shorter, open with the number"}'
```

## What the videos are, and are not

The videos are kinetic typography: text, shapes and colour, with a silent audio track. That suits tips, facts, lists, quotes and announcements, and it is what Claude can make on its own, end to end, without stock footage or voices. Claude is told never to invent statistics or quotes.

### How Claude directs them

The planning rules come from the [motion-video-director](../skills/motion-video-director/SKILL.md) skill, trimmed to what the renderer can do:

- **Structure:** hook in the first scene (under 3 seconds, no logo or "in this video"), then problem, solution, proof, and one clear call to action held for at least 2.5 seconds.
- **Intensity 1–5,** picked from the kind of video: 1 restrained (corporate, finance, health), 2 clarity-first (SaaS), 3 medium (educational), 4 high (social ads), 5 hyper (hooks, showcases). It sets entrance speed (520 ms at 1 down to 180 ms at 5), travel, and how loud the keyword is.
- **Keyword per scene:** one word of the heading, shown in the accent colour; larger from intensity 3, with a punch-in from 4. Filler words stay quiet.
- **Reading time:** each scene stays on screen at least 0.3 seconds per word plus 0.5 seconds. Scenes planned shorter than that are stretched before rendering.
- **Colour:** 60-30-10 (background, second background, accent), and text contrast of at least 4.5:1 is enforced.

The skill's approval gates (plan, preview, final) are the review step. The parts of the skill about voiceover, footage, stock assets and MCPs don't apply, because these videos have none of those. Still review what goes out under your name, especially with `auto_after` or `none`.
