# Among-Us-Live-Server

## Timer configuration

Game configuration files may include a top-level `timers` object. Each timer has an
`enabled` flag and a duration. Durations use seconds except for the optional
whole-game timer, which uses minutes:

```json
{
  "timers": {
    "killCooldown": { "enabled": true, "timeSeconds": 30 },
    "sabotageCooldown": { "enabled": true, "timeSeconds": 30 },
    "discussion": { "enabled": true, "timeSeconds": 60 },
    "voting": { "enabled": true, "timeSeconds": 45 },
    "game": { "enabled": true, "timeMinutes": 20 },
    "sabotage": { "enabled": true, "timeSeconds": 30 }
  }
}
```

After a meeting is called, the host starts discussion; the player voting screen
then shows a discussion countdown without vote choices. Discussion expiry starts
voting, and voting expiry reveals the results. The
game timer is enabled by default and pauses from a meeting call through the
results screen. An unresolved sabotage timer awards the game to the impostors;
the host can stop it with **Complete Sabotage**. Older configurations without
`timers` continue to work and use the defaults from
[`System/defaultconfig.json`](../Among-Us-Live-Mobile-System/System/defaultconfig.json).