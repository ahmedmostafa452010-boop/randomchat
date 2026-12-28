# webrtc/ - phase 2

Audio and video calls arrive in phase 2, as specified. Planned shape:

- signaling over the existing Socket.IO connection (`webrtc:offer`, `webrtc:answer`,
  `webrtc:ice`) relayed only to the current partner
- STUN/TURN configuration served to clients (`webrtc:config`)
- TURN server in `docker/` for clients behind symmetric NAT
- no recording: streams are peer-to-peer and nothing is written to disk

Nothing in this directory is implemented yet; it exists so the project layout
matches the specification from the start.
