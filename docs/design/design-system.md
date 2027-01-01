# The design system: Buddy

How tiny looks, and why. The variables live in `apps/web/src/tiny.css`, which custom UIs link too; the parts in
`apps/web/src/css/`. This page says how to use them.

![The four palettes: Snow, Sky, Lemon and Grape](../media/looks.png)

## The idea

tiny is a small character, and the work it hands out goes to helpers that look like it. So a glance says who is busy, who
rests, and who needs you. Everything else stays quiet: cards on a plain ground, no borders, no shadows except on things
that float.

## The phone comes first

tiny is used mostly on a phone. Design and check a screen there first, at 390 px wide with the keyboard open; the desktop
gets more room, not more features.

- **Size.** What you tap is at least `--tiny-tap` (44 px) high. `css/touch.css` gives the shared controls that size; a new
  control uses the variable or joins the list there. Fields have 16 px text, or iOS zooms into them.
- **Reach.** What you use often sits at the bottom: the message box, New chat, the sidebar's actions. Dialogs and menus
  (`openDialog`, `openMenu`) are sheets at the bottom. Only what you need rarely sits at the top.
- **Chats.** A swipe to the right, anywhere in a chat, opens the list; a swipe to the left closes it. A dot on the list's
  button says that another chat waits for you. Areas that scroll sideways keep their own swipe.
- **Keyboard.** The app takes the room that stays: `--app-height` and `--app-top` (`lib/phone.ts`), never `100vh`. A tap
  next to the text keeps the keyboard, and the last message stays in sight. Only search takes the focus by itself.
- **Edges.** `env(safe-area-inset-top)` above, `var(--safe-bottom)` below; the second is 0 while the keyboard is open.
- **Back.** What opens over the chat closes with Android's back gesture (`onBack`).
- **No hover.** Nothing may need a mouse over it to be seen.

## The terminal

The TUI has the same two signals: blue for what belongs to tiny, and a yellow fill for what waits for you (`c.accent` and
`c.needsYou` in `apps/tui/src/theme.ts`).

## Buddies (`components/ui/Buddy.ts`)

| Mood    | Looks                  | For                                      |
| ------- | ---------------------- | ---------------------------------------- |
| `idle`  | to the side            | the brand, a new chat                    |
| `works` | down, and bobs         | a running turn, command, or subagent     |
| `asks`  | up, with a lit antenna | a question for the user                  |
| `rests` | eyes closed            | a finished subagent, a schedule, offline |

- tiny itself has the color `--tiny-buddy`. Helpers take `helperColor(index)`, and grey (`--tiny-helper-idle`) when
  nothing is known but a name.
- A buddy is decoration: the words beside it say the same. It never stands alone.
- It blinks and bobs only when the system allows motion.

## Colors

| Variable                                         | For                                                            |
| ------------------------------------------------ | -------------------------------------------------------------- |
| `--tiny-bg`, `--tiny-sidebar`                    | the ground                                                     |
| `--tiny-surface`                                 | cards on it: answers, steps, dialogs, the message box          |
| `--tiny-surface-2`                               | quiet buttons, choices, hover, inline code                     |
| `--tiny-code-bg`                                 | code, and fields inside a card                                 |
| `--tiny-fg`, `--tiny-muted`, `--tiny-faint`      | text, its details, its small print                             |
| `--tiny-user`, `--tiny-user-fg`                  | what the user said, and "New chat"                             |
| `--tiny-action`, `--tiny-action-fg`              | the next thing to do: send, run, the first choice, "needs you" |
| `--tiny-accent`, `--tiny-accent-fg`              | links, focus, what is running in a workflow                    |
| `--tiny-danger`, `--tiny-success`, `--tiny-warn` | how it went                                                    |
| `--tiny-helper-1` … `-3`, `--tiny-helper-idle`   | helpers                                                        |

`--tiny-action` is a fill, never the color of text. If everything is yellow nothing is, so a view has one action.

### Palettes

The user picks one in the sidebar under Colors; it is kept on the device. Light and dark follow the system. Snow is the
default: its ground has no color, so the helpers stand out. Sky, Lemon, and Grape color the ground.

To add a palette: a `[data-palette="…"]` block in `tiny.css` for light, one for dark, and a line in `lib/palette.ts`.
`apps/server/test/palettes.test.ts` fails if a color is missing or if text has less contrast than 4.5 to 1.

## Type

- `--tiny-font-display` (Baloo 2, 700 to 800): names and questions. Titles, headings, the greeting.
- `--tiny-font` (Nunito): everything else. 600 for controls, 700 to 800 for emphasis.
- `--tiny-mono`: code, paths, output. Not for labels.
- Nothing below 12px, no capitals with wide spacing.

Both fonts are open (OFL 1.1), cover Latin and Vietnamese, and are served by the daemon, so nothing loads from elsewhere.

## Shape

- Buttons, rows, and single-line fields are pills. Cards have `--tiny-radius-card`; things inside a card `--tiny-radius`.
- A speech bubble has one tight corner, toward who speaks: bottom right for the user, bottom left for tiny's question.
- Cards have no border. A border means a field, or a state (focus, chosen).

## Chat

- While a turn runs, its steps show one by one. When it is answered and had three or more, they fold into "Did 6
  things"; failed steps and steps with an app stay in sight.
- What runs beside the answer is one line above the message box, with up to three helpers and a count; it hides while the
  keyboard is open. It opens the list, where each has its Stop. A helper has the same color there and at its step
  (`helperColorOf(id)`).
- A subagent's card holds its task, its steps as smaller cards, and its report.
- A step is pending, running, waiting, done, stopped, or failed. Each has its icon and, where the icon is not enough, a
  word.

## Words

Short and plain. tiny says what it did ("Did 6 things"), and a button says what happens ("Publish", not "OK").
