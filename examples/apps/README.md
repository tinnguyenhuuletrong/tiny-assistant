# Apps: three custom UIs, one engine

The same chat with three very different screens beside it. You build each one up by chatting, and can change it by hand
at the same time.

```sh
cp -R examples/apps assistant
cp assistant/tiny.example.yaml assistant/tiny.yaml   # it says `ui: race`; or pixel, or shop
make start
```

| App     | Ask the AI                                                      | Change it yourself               |
| ------- | --------------------------------------------------------------- | -------------------------------- |
| `race`  | "Plan my race from race/course.csv", and how you train          | change the goal time, move a gel |
| `pixel` | "Draw a chicken on a sunny hill", then "Make it hop"            | paint with your finger           |
| `shop`  | "Make a board of shop/week.csv", then "What should we do next?" | correct a number, tick a task    |

Each is one folder: `state.ts` (documents and actions), `index.html`, `view.js`, and `view.css`. All three keep the same
rules ([the guide](../../docs/custom-ui.md)):

- **The state is the app.** It is in the daemon's database, one set per chat. You and the AI change the same documents
  through the same actions; there is no other copy.
- **The view only draws it.** It computes what it can: the shop's state holds what was sold each day, and the totals,
  the change on last week, and the charts all come from that. Correct one number and every chart follows, on every
  screen.
- **Small parts.** A gel, a goal time, a row of pixels, a number: each is a part of its own. When you and the AI change
  different parts at the same moment, both stay. When you change the same part, yours stays, and the AI has to read
  it before it tries again.
- **One action, one commit.** `shiftFuel` moves everything you still have to eat at once, or nothing.
