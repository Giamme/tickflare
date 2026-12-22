---
type: added
breaking: false
audience: user
commits: 
---
Clients for relay rooms in Java and in C++, for mods of games written in either. The Java one needs Java 17 and nothing else, and uploads and downloads saves too; the C++ one is a header with no dependencies that takes any WebSocket, and a second one that brings libwebsockets. The same guide page says how to write a client in another language, and has a Worker to test it against. See [Clients in other languages](https://tickflare.gridpaper.dev/guide/native-clients).
