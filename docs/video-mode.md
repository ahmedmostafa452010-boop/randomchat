# Video mode (WebRTC)

One to one audio and video between the two matched people. No media passes through any server and nothing is recorded.

## How it fits together
- Matching, the 30 minute cap, Next, Disconnect, report and block are the same code as text mode.
- Signalling rides on the same Supabase realtime channel as the chat (`room:<id>`, broadcast event `rtc`): `ready`, `offer`, `answer`, `ice`, `mediastate`.
- Both peers can offer at the same moment (glare). The peer that did not start as offerer is "polite": it rolls back its own offer and answers; the other keeps its offer. Late answers to a replaced offer are ignored.
- The offerer retries every 3 seconds until an answer arrives, because the partner may not have joined the room channel yet.
- The initiator is the peer with the smaller user id, so both sides agree without a server round trip.
- `video-chat.js` owns the peer connection; `app.js` wires it to the page and to the transport.

## Media and privacy
- `getUserMedia` is called only after a match, and only when the visitor picked video.
- If the camera or microphone is refused, the user gets an Arabic message and continues the same session as text.
- Mic and camera can be switched off at any time; the other side sees "الميكروفون مكتوم" / "الكاميرا مقفولة".
- Every track is stopped when the session ends: Next, Disconnect, block, report, the partner leaving, or the 30 minute cap. A 5 second status poll ends the call within five seconds of the server ending the session.

## ICE
- STUN: `stun.l.google.com:19302` and `stun1.l.google.com:19302`. Public, free, no account.
- No TURN server is configured. Users behind symmetric NAT or strict corporate networks will fail to connect. A TURN server is the fix; Cloudflare Realtime TURN has a free tier (1 TB/month) but needs a Cloudflare account, and Twilio/Metered are paid.

## Testing
`/workspace/rtc-test/` holds puppeteer scripts that drive two real Chrome profiles with fake media devices. They verify: connection state reaches `connected` on both sides, remote video renders at 640x480, mic/camera toggles reach the partner, Next ends the call for both, report and block stop the local camera, the denied-camera fallback, and the phone layout.
