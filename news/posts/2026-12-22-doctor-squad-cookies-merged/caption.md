Hey all, Merry Christmas in advance. 🎄

This week in Elixpo, our agent that turns messy telemetry into clear actions, we added a new “Doctor squad” for our RTK runs. It watches the token ledger, looks for signs like token spikes, retry storms, looping runs, and invalid outputs, then files or updates one deduplicated GitHub incident when it finds something actionable.

We also added a small safety valve to the RTK router, so if a run starts misbehaving, it stops making model calls on its own instead of spiraling.

Thanks to koustavx08 on GitHub for building Doctor and the circuit breaker with care. First time contributor mention: none in this PR.

Crumb is on our GitHub, elixpo.

#Elixpo #OpenSource #BuiltInTheOpen
