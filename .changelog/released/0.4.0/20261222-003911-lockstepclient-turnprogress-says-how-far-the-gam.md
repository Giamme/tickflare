---
type: added
breaking: false
audience: user
commits: 
---
`LockstepClient.turnProgress()` says how far the game is from one turn to the next, for drawing units smoothly between turns. It keeps the pace the client plays turns at: twice as fast while it plays off turns that arrived in a bunch, and waiting while one is late. The guide has the recipe, and how to answer a click while its order waits for a turn. See [Drawing between turns](https://tickflare.gridpaper.dev/guide/lockstep#drawing-between-turns).
