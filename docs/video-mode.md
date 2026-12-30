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
- `getUserMedia` is called as soon as the visitor picks video, so their own preview shows while
  they wait in the queue; the same camera is reused when a partner arrives, with no second prompt.
- If the camera or microphone is refused, the user gets an Arabic message and continues the same session as text.
- Mic and camera can be switched off at any time; the other side sees "الميكروفون مكتوم" / "الكاميرا مقفولة".
- Every track is stopped when the session ends: Next, Disconnect, block, report, the partner leaving, or the 30 minute cap. A 5 second status poll ends the call within five seconds of the server ending the session.

## ICE
- STUN: `stun.l.google.com:19302` and `stun1.l.google.com:19302`. Public, free, no account.
- TURN: Metered Open Relay (the free plan, no card on the account). The browser never holds the
  account secret: it asks our own endpoint, `GET /api/turn`, which returns the `iceServers` array.
- `api/turn.js` holds one static Metered credential's credential-scoped apiKey in the Vercel
  environment (`METERED_TURN_API_KEY`, plus `METERED_DOMAIN`) and asks Metered for the `iceServers`
  array. The page never sees the account secret key, only that one credential's relay username and
  password.
- It is static rather than minted per request on purpose: Metered says a new credential can take up
  to two minutes to propagate, and its expiry is a hard cutoff that also kills calls in progress.
  That was observed directly - a call using a credential created seconds earlier gathered no relay
  candidate, and the same call worked two minutes later. Rotation is a manual step: create a new
  credential, update `METERED_TURN_API_KEY`, redeploy.
- If Metered is unreachable, or the free allowance is spent, the endpoint answers with STUN only
  and the call still tries a direct connection. A call never fails because of the relay endpoint.
- The free plan is hard-capped at 500 MB a month and the account has no payment method, so relay
  usage cannot turn into a bill. Past the cap the relay stops and calls fall back to direct.
- Vercel caches the endpoint response for 30 minutes at the edge, so the function is not called on
  every page load.
- Verified: two Chrome profiles forced onto `iceTransportPolicy: 'relay'` connect with audio and
  video both ways, which is the strict-NAT case TURN exists for.

## Testing
`/workspace/rtc-test/` holds puppeteer scripts that drive two real Chrome profiles with fake media devices. They verify: connection state reaches `connected` on both sides, remote video renders at 640x480, mic/camera toggles reach the partner, Next ends the call for both, report and block stop the local camera, the denied-camera fallback, and the phone layout.
