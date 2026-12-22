# Thrustball

An original rocket-car soccer game for the browser: drive, boost, jump, flip and fly to knock a giant ball into the other team's goal. It has CPU opponents at three difficulty levels and authoritative online multiplayer with client-side prediction.

## Run it

```bash
./start.sh          # or: npm install && npm start
```

Open **http://localhost:8080**. Set `PORT=9000 ./start.sh` to use a different port.

Node.js 18+ is required. If `node` isn't on your PATH, `start.sh` uses the portable copy in `~/.local/node`.

### Playing online with friends

The server hosts both the game page and the multiplayer rooms.

- **Same Wi-Fi/LAN:** start the server and have friends open `http://<your-local-ip>:8080`.
- **Over the internet:** forward TCP port 8080 on your router to this machine, or deploy the folder to any Node host (Render, Fly.io, a VPS), and share the URL.
- In the game: **Online Multiplayer → Create room**, then share the 4-letter code. Friends can join by code or from the open-rooms list. CPUs fill any empty slots, and a CPU takes over a player's car if that player disconnects.

## Modes

- **Play vs CPU:** 1v1 to 4v4. CPUs come in Rookie, Pro or All-Star, and matches last 3, 5 or 7 minutes.
- **Online:** rooms with team selection, spectating, lobby chat, quick chat, host settings and rematches.
- **Free Play:** unlimited boost. Press **R** to launch the ball near you.

## Controls (rebindable in-game)

Two keyboard layouts work at the same time:

| Action | Mouse + WASD | Arrow keys | Gamepad |
|---|---|---|---|
| Throttle / reverse (nose down / up in air) | W / S | ↑ / ↓ | RT / LT, left stick |
| Steer / yaw | A / D | ← / → | Left stick |
| Jump, double jump, flip (jump + direction) | Right mouse | Z (or J) | A |
| Boost | Left mouse | X (or K) | B |
| Powerslide / free air roll | Left Shift | C (or L) | X |
| Ball cam | Space | V | Y |
| Air roll left / right | Q / E | Q / E | LB / RB |
| Scoreboard | Tab (hold) | Tab | Back |
| Chat / quick chat | T / 1–8 | T / 1–8 | D-pad |
| Menu | Esc | Esc | Start |

Default camera: 110° FOV, 270 distance, 100 height, −3° angle, 0.5 stiffness (Settings → Camera).

## Mechanics implemented

These follow the car-soccer physics values documented by the open-source [RocketSim](https://github.com/ZealanL/RocketSim) project (MIT). The code here is Thrustball's own implementation.

- **Ball:** 91.25 radius, 30 mass (one sixth of a car), and 3% per second compounding drag. Against the arena it has 0.6 restitution and 0.35 Coulomb friction, with spin. It rests at 93.15 because of the surface margin. Spin is capped at 6 rad/s, so a ball rolling faster than about 560 uu/s skids and slows down before it rolls freely.
- **Car hits:** contact friction of 2.0 with no bounce, plus the extra hit impulse. That impulse is stronger at low speed and flattened vertically, and it re-applies at most every other tick during sustained contact.
- **Jumps:** a 291.7 impulse, then 1458 acceleration for 0.025 to 0.2s while held. The double jump or flip is available until 1.25s after the jump ends, or with no time limit if you drove off without jumping.
- **Flips (dodges):**
  - **Fast & punchy** is the default:
    - A full turn in about 0.52s, 65% more flip speed (a forward flip at 1410 takes you to about 2260), and touches made mid-flip hit 20% harder.
    - A 2.2× stronger double jump: about 890 high, versus 445 in Classic.
    - Your second jump or flip stays available until you use it or land, even deep into a boosted aerial.
  - **Classic** is the reference timing: torque-driven up to the 5.5 rad/s spin cap for 0.65s, with a 500 forward impulse and a 1.25s second-jump window.
  - The camera stays level during flips (you can turn on "Camera rotates with flips" in Settings → Camera). It orbits the car at a fixed distance with a capped swing speed, so ball cam glides around when the ball passes overhead.
  - Vertical speed is damped from 0.15s in (the flip stall), and pitch stays locked for 0.3s after the flip.
  - The impulse is 500 forward. Side flips scale up to 1.9× with speed, and flipping against your direction of travel scales up to 2.5 × 16/15.
  - A flip cancel drops the flip's pitch torque back under the normal spin cap, which is how half-flips and speed flips work. Air roll counts toward flip direction.
- **Air control:** pitch, yaw and roll torque with damping, including directional and free air roll. Boost accelerates harder in the air (1058) than on the ground (991). A boost tap fires for at least 0.1s.
- **Driving:** a raycast-wheel vehicle with spring/damper suspension and per-wheel tire friction.
  - The engine pushes up to 1600 uu/s², tapering to zero at 1550 uu/s (about 10% above the reference 1410). Boost tops out at 2530 (reference 2300) and accelerates 10% harder.
  - Braking is 3500 uu/s² and coasting 525 uu/s², and the car stops fully below 25 uu/s.
  - Front-wheel steering widens while you powerslide, and powerslide grip ramps in and out.
  - Steering is 20% sharper than the reference angles (`PHYS.STEER_SCALE`), so turns are about 20% tighter at every speed (checked in the tests).
- **Surfaces:** a sticky force that's stronger on steep surfaces while driving, and grip fades on walls when you let go of the throttle. Turtle auto-flip (jump while on your roof) and auto-roll back onto your wheels.
- **Hitbox:** sits forward of and above the car's center of mass, so flips and turns pivot behind its center.
- **Boost effects:** a big layered flame (white-hot core fading to team color, longer when supersonic) and a glowing team-colored ribbon trail that streams behind the car while boosting and fades out after.
- **Jump thrusters:** jumps fire little boost jets out of the car's underside, which keep streaming while you hold jump. Double jumps fire a bigger burst with a ripple ring.
- **Flip reset:** the wheels' suspension rays also hit the ball, so landing all four wheels on it counts as touching ground and gives your flip back. You can even jump off it.
- **Bumps and demos:** a front-bumper hit gives a speed-based bump with an upward kick, with separate ground and air curves and a 0.25s cooldown. A supersonic bumper hit on an opponent is a demolition, and Pro and All-Star CPUs go for them too. Supersonic starts at 2420 and holds above 2310 for up to 1s.
- **Goals:** the floor, sides and roof run straight from the mouth, and the back curves into all of them as quarter-pipes.
- **Boost:** 8 big pads (+100, 10s respawn, 208 pickup radius) and 22 small pads (+12, 4s respawn, 144 radius).
- **Match rules:** kickoffs with countdowns and randomized spawns, a clock that starts on the first touch, and a goal celebration. Regulation ends once the ball touches the ground at 0:00, and a tie goes to sudden-death overtime.
- **Stats:** goals, assists, saves, shots and demos, with points per action and an MVP.

## Architecture

```
shared/   math.js     vectors, quaternions
          arena.js    arena signed-distance field, pads, spawns
          physics.js  car + ball dynamics, all collisions (fixed 120 Hz)
          game.js     match rules, events, stats, (de)serialization
          ai.js       CPU drivers: ball prediction, intercepts, roles, dodges, aerials
server/   server.js   static files + WebSocket rooms, authoritative 120 Hz sim, 30 Hz snapshots
client/   main.js     menus, sessions, HUD, main loop
          render.js   Three.js scene, procedural car/arena/ball, particles, cameras
          net.js      prediction + full-world rollback/replay, correction smoothing
          input.js    keyboard/mouse/gamepad, rebinding
          audio.js    all sounds synthesized with WebAudio
```

The browser and the server run the same deterministic physics code. In an online match:

1. Each client sends its inputs to the server.
2. The server simulates the match and returns snapshots that say which of each client's inputs it has processed.
3. The client rewinds to the latest snapshot and replays the inputs the server hasn't processed yet.
4. Corrections are blended out visually.

## Tests

```bash
npm test                          # physics checks + full bot-vs-bot matches + rollback determinism
PORT=8091 npm start & npm run test:net -- 8091   # two headless clients play online
```
