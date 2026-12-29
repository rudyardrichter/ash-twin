#!/usr/bin/env bash
# An isolated copy of ashtwin for UI exploration. serve.mjs serves a production
# build of the web app, which every instance of the checkout shares.
# ASHTWIN_DEV_WEB=vite runs vite dev instead, for hot reload. Never touches
# ashtwin.toml or a real database.
#
# Ports are derived from the checkout's path and the instance, and pinned in the
# instance's ports.env. A port is kept while this stack's process, found by
# its pidfile, runs. Otherwise start takes the first free port from the pinned
# one, so it never adopts another stack's server.
#
# DEV_AUTH=1 turns on passkey sign-in. The app's origin is then localhost,
# because WebAuthn rejects an IP origin. ui.mjs attaches a virtual
# authenticator. DEV_KEYS=1 gives the server a key store, so it offers
# encryption. It requires DEV_AUTH=1.
#
# A stack only starts when nobody has touched the keyboard or mouse for
# ASHTWIN_DEV_IDLE_SECS (ASHTWIN_DEV_NOW=1 skips this) and a slot is free.
# Every checkout and instance on the machine shares one set of slots.
#
# usage: [DEV_AUTH=1] [DEV_KEYS=1] stack.sh start|stop|restart|status|reset|wait
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
INSTANCE="${ASHTWIN_DEV_INSTANCE:-}"
case "$INSTANCE" in
*[!A-Za-z0-9-]*)
	echo "ASHTWIN_DEV_INSTANCE may only hold letters, digits and dashes" >&2
	exit 1
	;;
esac
DEV="$ROOT/.dev${INSTANCE:+/instances/$INSTANCE}"
CONFIG="$DEV/ashtwin.dev.toml"
PORTS="$DEV/ports.env"

if [ -f "$PORTS" ]; then
	. "$PORTS"
fi
# Unset, these keep the modes of the last start; DEV_AUTH=0 turns sign-in off.
DEV_AUTH="${DEV_AUTH:-${AUTH:-0}}"
DEV_KEYS="${DEV_KEYS:-${KEYS:-0}}"
# With a key store, the server only starts when the nonce secret has 32 or more characters.
NONCE_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
WEB_MODE="${ASHTWIN_DEV_WEB:-${WEB_MODE:-build}}"
case "$WEB_MODE" in
build | vite) ;;
*)
	echo "ASHTWIN_DEV_WEB is build or vite" >&2
	exit 1
	;;
esac
BUILD="$ROOT/.dev/web"
JOBS="${ASHTWIN_DEV_JOBS:-4}"
if [ "$WEB_MODE" = build ]; then WEB_PROC=web; else WEB_PROC=vite; fi
OTHER_PROC="$([ "$WEB_PROC" = web ] && echo vite || echo web)"
h="$(printf '%s' "$ROOT$INSTANCE" | cksum | cut -d' ' -f1)"
API_PORT="${API_PORT:-$((7800 + h % 400))}"
WEB_PORT="${WEB_PORT:-$((5200 + h % 400))}"
UI_PORT="${UI_PORT:-$((9920 + h % 400))}"

api_up() { curl -sf --max-time 2 "http://127.0.0.1:$API_PORT/healthz" >/dev/null 2>&1; }
web_up() { curl -sf --max-time 2 "http://127.0.0.1:$WEB_PORT" >/dev/null 2>&1; }
# The server on the port can be another stack's, if ours lost a bind race and
# exited.
api_owned() { api_up && owns server; }
web_owned() { web_up && owns "$WEB_PROC"; }
port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t >/dev/null 2>&1; }
# Instances of a checkout can start at the same time, so a port that another
# one has pinned but not yet bound counts as taken.
pinned() {
	local f
	for f in "$ROOT"/.dev/ports.env "$ROOT"/.dev/instances/*/ports.env; do
		if [ -f "$f" ] && [ "$f" != "$PORTS" ] && grep -qx "[A-Z_]*=$1" "$f"; then return 0; fi
	done
	return 1
}
pick_free() {
	local p="$1"
	# fetch blocks 10080 as a bad port
	while port_busy "$p" || pinned "$p" || [ "$p" = 10080 ]; do p=$((p + 1)); done
	echo "$p"
}
program() { case "$1" in server) echo ashtwin-server ;; vite) echo vite ;; web) echo serve.mjs ;; ui) echo ui.mjs ;; esac; }
owns() { runs "$DEV/$1.pid" "$(program "$1")"; }

lock() {
	local tries=0
	until mkdir "$1" 2>/dev/null; do
		tries=$((tries + 1))
		# A wait this long means the process that took the lock died before releasing it.
		if [ "$tries" -gt 100 ]; then
			rmdir "$1" 2>/dev/null || true
			tries=0
		fi
		sleep 0.1
	done
}

SLOTS="${XDG_CACHE_HOME:-$HOME/.cache}/ashtwin-dev/slots"
SLOT="$SLOTS/$(printf '%s' "$DEV" | cksum | cut -d' ' -f1)"
IDLE_SECS="${ASHTWIN_DEV_IDLE_SECS:-300}"

# Off macOS the machine counts as idle; a CI runner or a cloud box has no one to disturb.
idle_for() {
	local s=""
	if [ "$(uname)" = Darwin ]; then
		s="$(ioreg -c IOHIDSystem -d 4 | awk '/HIDIdleTime/ {print int($NF / 1000000000); exit}')"
	fi
	echo "${s:-999999}"
}

slot_count() {
	local bytes n
	if [ "$(uname)" = Darwin ]; then
		bytes="$(sysctl -n hw.memsize)"
	else
		bytes="$(awk '/MemTotal/ {print $2 * 1024}' /proc/meminfo)"
	fi
	n=$((bytes / 2684354560))
	echo "${ASHTWIN_DEV_SLOTS:-$((n > 0 ? n : 1))}"
}

# Prints why one more stack would overload the machine, or nothing. Load and
# memory lag a start, so the last start must be at least 2 minutes old.
busy() {
	local age free load cpus hot=""
	age=$(($(date +%s) - $(stat -c %Y "$SLOTS.last" 2>/dev/null || stat -f %m "$SLOTS.last" 2>/dev/null || echo 0)))
	if [ "$(uname)" = Darwin ]; then
		free="$(sysctl -n kern.memorystatus_level)"
		read -r _ load _ < <(sysctl -n vm.loadavg)
		cpus="$(sysctl -n hw.ncpu)"
		hot="$(pmset -g therm 2>/dev/null | grep -E 'Warning Level = [1-9]' || true)"
	else
		free="$(awk '/MemTotal/ {t = $2} /MemAvailable/ {a = $2} END {print int(a * 100 / t)}' /proc/meminfo)"
		read -r load _ </proc/loadavg
		cpus="$(nproc)"
	fi
	if [ "$age" -lt 120 ]; then
		echo "the last stack started ${age}s ago"
	elif [ -n "$hot" ]; then
		echo "the machine is hot ($hot)"
	elif [ "$free" -lt 35 ]; then
		echo "only ${free}% of memory is free"
	elif awk -v l="$load" -v c="$cpus" 'BEGIN { exit !(l >= c / 2) }'; then
		echo "the load average is $load on $cpus cores"
	fi
}

# A pid recycled by another program doesn't count.
is() {
	case "$(ps -o command= -p "$1" 2>/dev/null)" in *"$2"*) return 0 ;; esac
	return 1
}
runs() { [ -f "$1" ] && is "$(cat "$1")" "$2"; }

# Write outside $SLOTS and rename in, so a reader never reads a half-written slot.
claim() {
	echo "$$ $DEV" >"$SLOTS.$$"
	mv "$SLOTS.$$" "$SLOT"
}

# A server and vite never exit on their own, so the ui daemon's 15-minute idle
# exit frees a forgotten stack's slot. In build mode, serve.mjs also keeps the
# slot live while a tab is open, by touching it.
slot_live() {
	local pid dir
	read -r pid dir 2>/dev/null <"$1" || return 1
	is "$pid" stack.sh || [ -n "$(find "$1" -mmin -5)" ] || runs "$dir/ui.pid" ui.mjs
}

# A dead slot's server, vite and web server are a forgotten stack.
reap() {
	local dir n
	dir="$(cut -d' ' -f2- "$1")"
	for n in server vite web; do
		if [ -z "$dir" ]; then break; fi
		if runs "$dir/$n.pid" "$(program "$n")"; then kill "$(cat "$dir/$n.pid")" 2>/dev/null || true; fi
		rm -f "$dir/$n.pid"
	done
	rm -f "$1"
}

kept() {
	local pid dir
	read -r pid dir 2>/dev/null <"$1" || return 0
	if is "$pid" stack.sh || runs "$dir/ui.pid" ui.mjs; then echo "$dir"; return; fi
	echo "$dir (a browser tab has it open, or it started in the last few minutes)"
}

holders() {
	local f
	for f in "$SLOTS"/*; do
		if [ ! -f "$f" ] || [ "$f" = "$SLOT" ]; then continue; fi
		if slot_live "$f"; then kept "$f"; else reap "$f"; fi
	done
}

# A live slot here means this stack is running or restarting, or a wait took the slot. Check and
# claim under the lock, so a waiter's reap can't free it between the two.
turn() {
	mkdir -p "$SLOTS"
	lock "$SLOTS.lock"
	if [ -f "$SLOT" ] && slot_live "$SLOT"; then
		if [ "${1:-}" = take ]; then claim; fi
		rmdir "$SLOTS.lock"
		return 0
	fi
	rmdir "$SLOTS.lock"
	local idle who n why=""
	idle="$(idle_for)"
	if [ "${ASHTWIN_DEV_NOW:-0}" != 1 ] && [ "$idle" -lt "$IDLE_SECS" ]; then
		echo "the machine is in use: last input ${idle}s ago, and a stack waits for ${IDLE_SECS}s without any" >&2
		return 1
	fi
	lock "$SLOTS.lock"
	who="$(holders)"
	n="$(printf '%s' "$who" | grep -c . || true)"
	if [ "$n" -ge "$(slot_count)" ]; then
		why="every dev stack slot is taken"
	elif [ "$n" -gt 0 ] && [ -z "${ASHTWIN_DEV_SLOTS:-}" ]; then
		why="$(busy)"
	fi
	if [ -n "$why" ]; then
		rmdir "$SLOTS.lock"
		echo "$why. Running:" >&2
		printf '%s\n' "$who" | sed 's/^/  /' >&2
		return 1
	fi
	if [ "${1:-}" = take ]; then
		claim
		touch "$SLOTS.last"
	fi
	rmdir "$SLOTS.lock"
}

# Takes the slot, so no other waiter gets it before this stack starts.
wait_turn() {
	local said=""
	until turn take 2>"$DEV/turn.why"; do
		if [ -z "$said" ]; then
			cat "$DEV/turn.why"
			echo "waiting..."
			said=1
		fi
		sleep 20
	done
	echo "it is this stack's turn, and its slot is held for a few minutes: start it now"
}

wait_for() {
	for _ in $(seq 1 100); do
		if "$1"; then return 0; fi
		sleep 0.2
	done
	echo "error: $2 did not come up; see logs in $DEV" >&2
	exit 1
}

# Sets DEV_COOKIE for the command, which must send it as its Cookie header.
as() {
	local handle="$1"
	shift
	node "$ROOT/scripts/dev/session.mjs" with "$DEV" "$handle" "$@"
}

post() {
	node "$ROOT/scripts/dev/api.mjs" --as "$1" call POST "$2" "$3" | sed -n 1p || true
}

# Title and body go into the JSON unescaped, so neither may contain a double
# quote or a backslash.
seed_note() {
	local code
	code="$(post "$1" /notes "{\"title\":\"$2\",\"body\":\"$3\"}")"
	case "$code" in
	201) echo "created  $2" ;;
	409) echo "exists   $2  (skipped)" ;;
	*)
		echo "error: seeding \"$2\" answered $code" >&2
		exit 1
		;;
	esac
}

kill_pidfile() {
	local f="$DEV/$1.pid"
	[ -f "$f" ] || return 0
	local pid
	pid="$(cat "$f")"
	if is "$pid" "$(program "$1")"; then
		kill "$pid" 2>/dev/null || true
		for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
		kill -9 "$pid" 2>/dev/null || true
	fi
	rm -f "$f"
}

# lock() would break a lock after about 10 seconds, and a build takes minutes.
hold() {
	local pid
	until mkdir "$1" 2>/dev/null; do
		pid="$(cat "$1/pid" 2>/dev/null || true)"
		if [ -n "$pid" ] && ! is "$pid" stack.sh; then rm -rf "$1"; fi
		if [ -z "$pid" ] && [ -n "$(find "$1" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rm -rf "$1"; fi
		sleep 1
	done
	echo $$ >"$1/pid"
}

# Other instances serve $BUILD while one instance rebuilds it, so never build into it
# directly. Touch the stamp before the build, so the next start rebuilds for a
# file edited during it.
build_web() {
	local lock="$ROOT/.dev/web.lock" stamp="$ROOT/.dev/web.stamp"
	hold "$lock"
	# An INT or TERM trap must exit, or the script continues after the signal.
	trap "rm -rf '$lock'" EXIT
	trap 'exit 1' INT TERM
	if [ -f "$BUILD/.built" ] &&
		[ -z "$(cd "$ROOT/web" && find src static scripts vite.config.ts package-lock.json "$ROOT/scripts/dev/stack.sh" -newer "$BUILD/.built" -print -quit)" ]; then
		rm -rf "$lock"
		trap - EXIT INT TERM
		return 0
	fi
	echo "building the web app..."
	touch "$stamp"
	rm -rf "$BUILD.next" "$BUILD.old"
	# vite build makes a development build when it inherits NODE_ENV=test from vitest.
	if ! (cd "$ROOT/web" && NODE_ENV=production ASHTWIN_WEB_OUT="$BUILD.next" nice -n 10 node_modules/.bin/vite build \
		>"$ROOT/.dev/web-build.log" 2>&1); then
		rm -f "$SLOT"
		echo "error: the web build failed; see $ROOT/.dev/web-build.log" >&2
		exit 1
	fi
	mv "$stamp" "$BUILD.next/.built"
	if [ -d "$BUILD" ]; then mv "$BUILD" "$BUILD.old"; fi
	mv "$BUILD.next" "$BUILD"
	rm -rf "$BUILD.old" "$lock"
	trap - EXIT INT TERM
}

start() {
	if [ "$DEV_KEYS" = 1 ] && [ "${DEV_AUTH:-0}" != 1 ]; then
		echo "DEV_KEYS=1 requires DEV_AUTH=1" >&2
		exit 2
	fi
	mkdir -p "$DEV"
	if ! turn take; then
		echo "not starting. Run \`stack.sh wait\` in the background, then start again when it returns." >&2
		exit 75
	fi
	# A named instance starts with empty databases. A server killed alone leaves
	# its pidfile behind, so a start after that keeps the data.
	if [ -n "$INSTANCE" ] && [ ! -f "$DEV/server.pid" ]; then
		rm -f "$DEV"/dev.db* "$DEV"/auth.db*
		rm -rf "$DEV/keys"
	fi

	local lock="$ROOT/.dev/ports.lock"
	lock "$lock"
	owns server || API_PORT="$(pick_free "$API_PORT")"
	# stop the other mode's web server first, or pick_free finds the port busy
	# and picks another
	if owns "$OTHER_PROC"; then kill_pidfile "$OTHER_PROC"; fi
	if ! owns "$WEB_PROC"; then
		local old="$WEB_PORT"
		WEB_PORT="$(pick_free "$WEB_PORT")"
		# The server only reads public_origin when it starts.
		if [ "$DEV_AUTH" = 1 ] && [ "$WEB_PORT" != "$old" ]; then kill_pidfile server; fi
	fi
	owns ui || UI_PORT="$(pick_free "$UI_PORT")"
	cat >"$PORTS" <<-EOF
		API_PORT=$API_PORT
		WEB_PORT=$WEB_PORT
		UI_PORT=$UI_PORT
		AUTH=${DEV_AUTH:-0}
		KEYS=$DEV_KEYS
		WEB_MODE=$WEB_MODE
	EOF
	rmdir "$lock"
	local API="http://127.0.0.1:$API_PORT"
	local WEB="http://127.0.0.1:$WEB_PORT"

	cat >"$CONFIG" <<-EOF
		# dev instance (generated by scripts/dev/stack.sh)
		[server]
		bind = "127.0.0.1:$API_PORT"

		[storage]
		db_path = "dev.db"
		auth_db_path = "auth.db"
	EOF
	if [ "$DEV_KEYS" = 1 ]; then echo 'key_store = "keys"' >>"$CONFIG"; fi
	if [ "${DEV_AUTH:-0}" = 1 ]; then
		cat >>"$CONFIG" <<-EOF

			[auth]
			public_origin = "http://localhost:$WEB_PORT"
		EOF
	fi

	"$ROOT/scripts/dev/seed-target.sh"
	echo "building ashtwin-server + ashtwin-cli..."
	# each rustc job can take a GB or more, and an 8 GB machine swaps at cargo's default -j
	# Line tables keep a backtrace's file:line. Changing the dependencies' profile
	# would rebuild them all and waste the seeded target/.
	(cd "$ROOT" && CARGO_INCREMENTAL=0 nice -n 10 cargo build -q -j "$JOBS" -p ashtwin-server -p ashtwin-cli \
		--config 'profile.dev.package.ashtwin-markdown.debug="line-tables-only"' \
		--config 'profile.dev.package.ashtwin-core.debug="line-tables-only"' \
		--config 'profile.dev.package.ashtwin-server.debug="line-tables-only"' \
		--config 'profile.dev.package.ashtwin-cli.debug="line-tables-only"')
	if [ "$WEB_MODE" = build ]; then build_web; fi

	if api_owned; then
		echo "ashtwin-server already up at $API"
	else
		# our server is stale if it doesn't respond on API_PORT, for example after
		# ports.env changed
		if owns server; then kill_pidfile server; fi
		ASHTWIN_CONFIG="$CONFIG" ASHTWIN_NONCE_SECRET="$NONCE_SECRET" \
			nohup nice -n 10 "$ROOT/target/debug/ashtwin-server" \
			>"$DEV/server.log" 2>&1 &
		echo $! >"$DEV/server.pid"
		wait_for api_owned "ashtwin-server ($API)"
		echo "ashtwin-server up at $API (db: $DEV/dev.db)"
	fi

	local invite="" debug="$ROOT/target/debug/ashtwin-debug"
	if [ "${DEV_AUTH:-0}" = 1 ]; then
		local admin=(env ASHTWIN_CONFIG="$CONFIG" ASHTWIN_NONCE_SECRET="$NONCE_SECRET" RUST_LOG=error
			"$ROOT/target/debug/ashtwin-server" user)
		invite="$("${admin[@]}" add dev --name "Dev User" 2>/dev/null || "${admin[@]}" reinvite dev 2>/dev/null)"
		# shellcheck disable=SC2016  # the inner sh expands these
		as dev sh -c '"$1" --server "$2" --header "Cookie: $DEV_COOKIE" --header "Origin: $3" seed' \
			sh "$debug" "$API" "http://localhost:$WEB_PORT"
		"${admin[@]}" add mira --name Mira >/dev/null 2>&1 || true
		local onboarded
		onboarded="$(post mira /me/onboard '{"hue":330}')"
		case "$onboarded" in
		2??) ;;
		*)
			echo "error: onboarding mira answered $onboarded" >&2
			exit 1
			;;
		esac
		seed_note mira "Tidepools" "Anemones close up when the water goes out."
		seed_note mira "Night herons" "They wait at the edge of the [[Tidepools]] after dark."
		seed_note dev "Beach walk" "We walked down to the [[Tidepools]]"
	else
		"$debug" --server "$API" seed
	fi

	if web_owned; then
		echo "web ($WEB_MODE) already up at $WEB"
	else
		if owns "$WEB_PROC"; then kill_pidfile "$WEB_PROC"; fi
		# exec so $! is the server itself, not an intermediate bash
		if [ "$WEB_MODE" = build ]; then
			(exec nohup nice -n 10 node "$ROOT/scripts/dev/serve.mjs" "$BUILD" "$WEB_PORT" "$API" "$SLOT") \
				>"$DEV/web.log" 2>&1 &
		else
			(cd "$ROOT/web" && exec env ASHTWIN_API="$API" ASHTWIN_VITE_CACHE="$DEV/vite" nohup nice -n 10 node_modules/.bin/vite dev \
				--host 127.0.0.1 --port "$WEB_PORT" --strictPort) >"$DEV/vite.log" 2>&1 &
		fi
		echo $! >"$DEV/$WEB_PROC.pid"
		wait_for web_owned "the web server ($WEB)"
		echo "web ($WEB_MODE) up at $WEB"
	fi

	echo
	if [ "${DEV_AUTH:-0}" = 1 ]; then
		WEB="http://localhost:$WEB_PORT"
		echo "invite: $invite"
	fi
	echo "app:    $WEB"
	echo "api:    $API"
	echo "logs:   $DEV/server.log  $DEV/$WEB_PROC.log"
	if [ "$WEB_MODE" = build ]; then echo "build:  $ROOT/.dev/web-build.log"; fi
	echo "next:   node $ROOT/scripts/dev/ui.mjs start"
	# slot_live() counts the slot's age from here, not from before the build
	touch "$SLOT"
}

halt() {
	node "$ROOT/scripts/dev/ui.mjs" stop 2>/dev/null || true
	kill_pidfile ui
	kill_pidfile vite
	kill_pidfile web
	kill_pidfile server
}

stop() {
	halt
	rm -f "$SLOT"
	echo "stopped"
}

status() {
	if api_up; then echo "ashtwin-server: up (http://127.0.0.1:$API_PORT)"; else echo "ashtwin-server: down (port $API_PORT)"; fi
	if web_up; then echo "web ($WEB_MODE): up (http://127.0.0.1:$WEB_PORT)"; else echo "web ($WEB_MODE): down (port $WEB_PORT)"; fi
}

# A restart or reset of a running stack keeps its slot, so the start that
# follows skips the idle check.
restart() {
	if [ -f "$SLOT" ] && slot_live "$SLOT"; then claim; fi
	halt
	start
}

reset() {
	if [ -f "$SLOT" ] && slot_live "$SLOT"; then claim; fi
	halt
	rm -f "$DEV"/dev.db "$DEV"/dev.db-shm "$DEV"/dev.db-wal "$DEV"/auth.db "$DEV"/auth.db-shm "$DEV"/auth.db-wal
	# The key store's log is only valid together with its databases.
	rm -rf "$DEV/keys"
	echo "databases wiped"
	start
}

case "${1:-}" in
start) start ;;
stop) stop ;;
status) status ;;
restart) restart ;;
reset) reset ;;
wait)
	mkdir -p "$DEV"
	wait_turn
	;;
*)
	echo "usage: $0 start|stop|restart|status|reset|wait" >&2
	exit 1
	;;
esac
