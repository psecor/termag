package cli

// The command table below is the CLI's source of truth for its commands' help, options and
// argument limits: hand-maintained (it was generated from cli/src/args.ts while the Node CLI was
// the implementation; see the gotcha cli-go-generated-and-ported). A new command is a new entry
// here plus its handler, and `make -C cli-go generate` rewrites its help and parse fixtures from
// this table's output. Until the Node CLI (cli/) is deleted, a change to a fallback command's
// help or options in cli/ is hand-ported here the same way.

// OptionSpec is one option of node:util parseArgs' config.
type OptionSpec struct {
	Name     string
	String   bool // type 'string'; otherwise 'boolean'
	Short    string
	Multiple bool
}

// CommandSpec is one entry of COMMANDS (args.ts).
type CommandSpec struct {
	Name        string
	Summary     string
	Usage       string
	Options     []OptionSpec
	MaxArgs     int
	Details     string
	Passthrough bool
}

const maxArgsUnlimited = int(^uint(0) >> 1)

var (
	// A package-level initializer, not init(): command files register() in their own init(),
	// which may run before this file's (init order follows file names).
	specByName  = indexSpecs()
	unionByName map[string]OptionSpec
	unionShort  map[string]string // short letter -> long name
	groupSet    map[string]bool
)

func indexSpecs() map[string]*CommandSpec {
	m := make(map[string]*CommandSpec, len(commandSpecs))
	for i := range commandSpecs {
		m[commandSpecs[i].Name] = &commandSpecs[i]
	}
	return m
}

func init() {
	// allOptions(): the global options, then every command's, a later one
	// replacing an earlier one of the same name, and multiple if any is.
	unionByName = map[string]OptionSpec{}
	unionShort = map[string]string{}
	add := func(o OptionSpec) {
		prev, had := unionByName[o.Name]
		if (o.Multiple || (had && prev.Multiple)) && o.String {
			o.Multiple = true
		}
		unionByName[o.Name] = o
	}
	for _, o := range globalOptions {
		add(o)
	}
	for _, s := range commandSpecs {
		for _, o := range s.Options {
			add(o)
		}
	}
	for name, o := range unionByName {
		if o.Short != "" {
			unionShort[o.Short] = name
		}
	}
	groupSet = map[string]bool{}
	for _, g := range commandGroups {
		groupSet[g] = true
	}
}

func (s *CommandSpec) option(name string) (OptionSpec, bool) {
	for _, o := range s.Options {
		if o.Name == name {
			return o, true
		}
	}
	return OptionSpec{}, false
}

var globalOptions = []OptionSpec{
	{Name: "json", String: false},
	{Name: "yes", String: false},
	{Name: "host", String: true},
	{Name: "help", String: false, Short: "h"},
	{Name: "version", String: false},
}

var commandSpecs = []CommandSpec{
	{
		Name:    "demo-voice eligibility",
		Summary: "Check demo voice access",
		Usage:   "termag demo-voice eligibility [--language <code>] [--json]",
		Options: []OptionSpec{{Name: "language", String: true}},
	},
	{
		Name:    "demo-voice narrate",
		Summary: "Record a scene in your enrolled demo voice",
		Usage:   "termag demo-voice narrate --text-file <utf8-script> --output <wav> [--direct] [--language <code>]",
		Options: []OptionSpec{{Name: "language", String: true}, {Name: "text-file", String: true}, {Name: "output", String: true}, {Name: "direct"}},
	},
	{
		Name:    "login",
		Summary: "Sign this device in through the browser",
		Usage:   "termag login [--device <name>]",
		MaxArgs: 0,
		Options: []OptionSpec{
			{Name: "device", String: true},
		},
	},
	{
		Name:    "logout",
		Summary: "Sign this device out and revoke its token",
		Usage:   "termag logout",
		MaxArgs: 0,
		Options: nil,
	},
	{
		Name:    "whoami",
		Summary: "Show the signed-in user and the orchestrator",
		Usage:   "termag whoami",
		MaxArgs: 0,
		Options: nil,
	},
	{
		Name:    "doctor",
		Summary: "Check this machine's termag setup and offer to fix what is missing; --connect runs one command over the real path to a box",
		Usage:   "termag doctor [--connect [<box>]] [--yes]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "connect", String: false},
		},
	},
	{
		Name:    "box list",
		Summary: "List your boxes",
		Usage:   "termag box list",
		MaxArgs: 0,
		Options: nil,
	},
	{
		Name:    "project list",
		Summary: "List your projects as <box>/<project>",
		Usage:   "termag project list",
		MaxArgs: 0,
		Options: nil,
	},
	{
		Name:    "box create",
		Summary: "Create a box; --size small (2 vCPU, 8 GB), medium (4, 16) or large (4, 32), else your default size; --disk 50 to 300 GB, else the repository diskGiB, else the configured default; --minimal for the lean image; --no-setup to turn termag setup off",
		Usage:   "termag box create <name> [--size small|medium|large] [--disk <GB>] [--from <github-url>] [--setup|--no-setup] [--wait] [--timeout <seconds>] [--if-not-exists] [--for-ask] [--minimal]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "size", String: true},
			{Name: "disk", String: true},
			{Name: "from", String: true},
			{Name: "setup", String: false},
			{Name: "no-setup", String: false},
			{Name: "wait", String: false},
			{Name: "timeout", String: true},
			{Name: "if-not-exists", String: false},
			{Name: "for-ask", String: false},
			{Name: "minimal", String: false},
		},
	},
	{
		Name:    "box start",
		Summary: "Start a stopped box; its projects come back on their own",
		Usage:   "termag box start <box> [--wait] [--timeout <seconds>]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "wait", String: false},
			{Name: "timeout", String: true},
		},
	},
	{
		Name:    "box update",
		Summary: "Update the termag on a running box to what a current box runs; its tmux panes keep running, and an agent restart is deferred while cloud sessions run",
		Usage:   "termag box update <box>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "box stop",
		Summary: "Stop a box, keeping its disk and projects; a box running Claude Code cloud sessions needs --force, which ends them",
		Usage:   "termag box stop <box> [--force] [--yes]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "force", String: false},
		},
	},
	{
		Name:    "box keep",
		Summary: "Keep a running box up: restart its idle clock, as using it would, so auto-park waits another full limit",
		Usage:   "termag box keep <box>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "box set",
		Summary: "Change box settings: --auto-park parks it after that long idle, --terminate-after terminates it after that long parked",
		Usage:   "termag box set <box> [--auto-park <hours>h|off] [--terminate-after <days>d|off]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "auto-park", String: true},
			{Name: "terminate-after", String: true},
		},
	},
	{
		Name:    "box rename",
		Summary: "Rename a box; its projects stay on it, now named <new-name>/<project>",
		Usage:   "termag box rename <box> <new-name>",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "box resize",
		Summary: "Resize a box to small (2 vCPU, 8 GB), medium (4, 16) or large (4, 32): it stops for two to three minutes, and running turns stop with it; a stopped or hibernated box is resized and left stopped. --disk grows its disk (up to 300 GB, never smaller, once every six hours) with the box up",
		Usage:   "termag box resize <box> [small|medium|large] [--disk <GB>] [--force] [--wait] [--timeout <seconds>] [--yes]",
		MaxArgs: 2,
		Options: []OptionSpec{
			{Name: "force", String: false},
			{Name: "wait", String: false},
			{Name: "timeout", String: true},
			{Name: "disk", String: true},
		},
	},
	{
		Name:    "box rm",
		Summary: "Terminate a box and archive its projects",
		Usage:   "termag box rm <box> [--yes]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "project create",
		Summary: "Create a project on a box, or on a new box with --new-box (at --size, else the repository's or environment's or your default size)",
		Usage:   "termag project create <box>/<name> --agent <agent> [--model opus|sonnet|haiku|fireworks:<model>|codex:<model>] [--effort <level>] [--from <template|github-url|box/project> | --environment <name>] [--new-box [--size small|medium|large] [--disk <GB>] [--setup|--no-setup] [--timeout <seconds>]] [--if-not-exists] [--for-ask]",
		MaxArgs: 1,
		Details: "--environment <name>  Start from an environment: the project holds its repositories, a\n                      multi-repo project for two or more, and with --new-box the box is sized by its definition\n                      (--size and --disk still win). Instead of --from.\n--model <model>       What its main workstream starts on, in its agent pane and its chat: opus, sonnet or haiku\n                      (Claude Code: --agent claude or claude-chat), or fireworks:<model> for an open-weight model on\n                      Fireworks, by its id or its last part (fireworks:kimi-k3, or fireworks alone for your default;\n                      --agent claude, claude-chat or selfhost). termag models lists yours. A Fireworks model\n                      that is not on for you is refused, never swapped for Claude. codex:<model> (e.g.\n                      codex:gpt-6.2-sol) starts the chat on Codex on that GPT model (--agent claude-chat; needs\n                      Codex on for you in the chat). Without it, the default.\n--effort <level> is what its chat turns run at: low, medium, high, xhigh or max, or default for\n  the model's own; one its model takes (a Fireworks model takes none; termag models lists them).\n  Behind effort-choice-enabled: off, it is not kept and termag says so.",
		Options: []OptionSpec{
			{Name: "agent", String: true},
			{Name: "model", String: true},
			{Name: "effort", String: true},
			{Name: "from", String: true},
			{Name: "environment", String: true},
			{Name: "new-box", String: false},
			{Name: "size", String: true},
			{Name: "disk", String: true},
			{Name: "setup", String: false},
			{Name: "no-setup", String: false},
			{Name: "timeout", String: true},
			{Name: "if-not-exists", String: false},
			{Name: "for-ask", String: false},
		},
	},
	{
		Name:    "project rename",
		Summary: "Rename a project; it stays on the same box",
		Usage:   "termag project rename <box>/<project> <new-name>",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "project archive",
		Summary: "Archive a project",
		Usage:   "termag project archive <box>/<project> [--yes]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:        "ssh",
		Summary:     "Open a shell on a box or in a project's directory, or run a command there",
		Usage:       "termag ssh <box>[/<project>] [<ssh options>] [-- <cmd>]\n\ntermag flags go before <box>; everything after it goes to ssh. One <cmd> argument is a\nshell command line, as with ssh; several are words passed through intact.\n  termag ssh devbox/my-project -- claude -p \"fix the failing test\"\n  termag ssh devbox/my-project -N -L 3000:localhost:3000",
		MaxArgs:     1,
		Passthrough: true,
		Options:     nil,
	},
	{
		Name:    "attach",
		Summary: "Attach this terminal to a project's agent session (--ctrl: its ctrl shell)",
		Usage:   "termag attach <box>/<project> [--ctrl]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "ctrl", String: false},
		},
	},
	{
		Name:    "ssh-config",
		Summary: "Print, or with --install add, the `Host termag-*` entry for ~/.ssh/config",
		Usage:   "termag ssh-config [--install] [--wake]\n\nThen `ssh termag-<box>`, scp, rsync and editor Remote-SSH reach every box you own, and\n`ssh termag-<box>.<project>` (or `.ctrl`) attaches to a project's agent (or ctrl shell).\nRe-run it after adding a box or a project.\nWith --wake, connecting to a stopped or hibernated box starts it first. An editor\nthat reconnects on its own then keeps a parked box up, so it is off by default.",
		MaxArgs: 0,
		Options: []OptionSpec{
			{Name: "install", String: false},
			{Name: "wake", String: false},
		},
	},
	{
		Name:    "ssh-proxy",
		Summary: "The ssh-config entry's ProxyCommand (run by ssh, not by hand)",
		Usage:   "termag ssh-proxy [--wake [--timeout <seconds>]] termag-<box> <port>\n\n--wake starts a stopped or hibernated box (one still stopping or hibernating once it\nhas), as `termag box start --wait` does, then connects. Progress goes to stderr.\n--timeout bounds each wait (default 600).",
		MaxArgs: 2,
		Options: []OptionSpec{
			{Name: "wake", String: false},
			{Name: "timeout", String: true},
		},
	},
	{
		Name:    "forward",
		Summary: "Forward local ports to ports on a box through the orchestrator, until Ctrl-C",
		Usage:   "termag forward <box> <port>[:<local>]…\n\nEach <port> on the box is reached at localhost:<local> (default: the same port) on\n127.0.0.1 and ::1 only. Local ports start at 1024.\n  termag forward devbox 3000 5173\n  termag forward devbox 80:8080",
		MaxArgs: 101,
		Options: nil,
	},
	{
		Name:    "preview publish",
		Summary: "Publish a port of a workstream's box at https://<name>.<preview domain>",
		Usage:   "termag preview publish [<box>/<project>[@<workstream>]] <port> [--name <name>] [--audience owner|people|link] [--email <address>]… [--ttl <hours>] [--public-host]",
		MaxArgs: 2,
		Details: "--name is the hostname label: 3 to 40 of a-z, 0-9 and -, suggested from the project and workstream.\n--audience owner (the default) is you and the project's collaborators; people adds each --email;\nlink is anyone signed in to termag with the link, whose token is printed once.\n--ttl is 1 to 168 hours (default 24). --public-host sends the app the public Host instead of\nlocalhost:<port>. Publishing a name again for the same workstream renews it.\nWith <port> alone, the project and workstream are the checkout you are in, on its box.\nFrom a sign-in made on a box, --audience people or link prints a link to confirm in your browser\nand waits for it: anything on the box can use that sign-in, so it can't share beyond you alone.\n  termag preview publish 5173\n  termag preview publish devbox/webapp@feature-x 5173 --name webapp-feature-x",
		Options: []OptionSpec{
			{Name: "name", String: true},
			{Name: "audience", String: true},
			{Name: "email", String: true, Multiple: true},
			{Name: "ttl", String: true},
			{Name: "public-host", String: false},
		},
	},
	{
		Name:    "preview list",
		Summary: "List your live preview links, or a project's links and pending requests",
		Usage:   "termag preview list [<box>/<project>]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "preview revoke",
		Summary: "Revoke one of your preview links by its name",
		Usage:   "termag preview revoke <name> [--yes]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "preview run",
		Summary: "Run a dev server confined to this checkout, so a preview link of it can be shared beyond you",
		Usage:   "termag preview run [--allow <port>,…] [--repo <dir>] [--port <port>] -- <command> [args]…",
		MaxArgs: 256,
		Details: "The box's agent starts <command> in a copy of the checkout you are in, under Landlock and seccomp:\nit can't read the rest of your home directory, write the checkout, reach your tmux, Docker or the\nagent, or connect to port 80 (instance metadata). Edits to the checkout reach it, so HMR works.\nIts TCP connects reach only port 443 and the ports you --allow, on this box or anywhere: name the\napp's own API or database (--allow 3001,5432), never a debugger's port. Port 80 can't be allowed.\nLinks for named people or for anyone on termag with the link need their port started this way.\n--port sets PORT for the app. --repo names the repository in a multi-repository workstream.\nCtrl-C stops it.\n  termag preview run -- npm run dev\n  termag preview run --port 5173 -- npx vite --port 5173\n  termag preview run --allow 3001,5432 -- npm run dev",
		Options: []OptionSpec{
			{Name: "allow", String: true},
			{Name: "repo", String: true},
			{Name: "port", String: true},
		},
	},
	{
		Name:    "preview request",
		Summary: "Ask the box's owner to share a port as a preview link (for agents on a box)",
		Usage:   "termag preview request <port> [--note <text>]",
		MaxArgs: 1,
		Details: "Run it in a workstream's checkout on its box. The owner sees the request in the project's Share\ndialog and on Slack, and publishes it (for them and the project's collaborators only, to start with) or\ndeclines it. It waits 24 hours.\n--note says what the port is, up to 200 characters; the owner sees it as your words.\nA box can ask 10 times an hour. Asking again for the same port says where the request stands: still\nwaiting, or published, declined or expired, and when. Once it was answered, the owner isn't asked again\nfor 12 hours, so don't ask again in a loop.\n  termag preview request 5173 --note \"the Vite dev server for the checkout page\"",
		Options: []OptionSpec{
			{Name: "note", String: true},
		},
	},
	{
		Name:    "ask",
		Summary: "Ask another project's agent; prints its answer and a draft PR for any commits (a --thread follow-up while it works joins the running turn)",
		Usage:   "termag ask <box>/<project>[@<workstream>][:<repo>] <prompt|-> [--title <text>] [--model opus|sonnet|haiku|fireworks:<model>|vercel:<provider/model>|codex:<model>] [--effort <level>] [--thread <id>] [--update-pr <n>] [--no-wait] [--no-notify] [--timeout <seconds>]\n       termag ask --new-box [--size small|medium|large] [--disk <GB>] [--from <box/project|template|github-url>... | --environment <name>] <box>/<project>[:<repo>] <prompt|-> [--title <text>] [--model opus|sonnet|haiku|fireworks:<model>|vercel:<provider/model>|codex:<model>] [--effort <level>] [--no-wait] [--no-notify]\n       termag ask --reply <message> [--no-wait] [--timeout <seconds>]\n       termag ask --cancel <message>\n       termag ask --inbox\n       termag ask --targets\n       termag ask --find <title>\n\nA multi-repo project is asked one repository at a time, <box>/<project>[@<workstream>]:<repo>: the run\nstarts in that repository's checkout, or the workstream's worktree of it. --targets lists each one.",
		MaxArgs: 2,
		Details: "--title <text>   Names the thread: what it is about, plus the PR number if any, at most 60 characters,\n                 e.g. --title \"Members-only file composer (#765)\". termag shows the thread by this name (sidebar, tabs,\n                 Files, chat header); an untitled thread shows as ask-<thread id>. Nothing is taken from the prompt.\n                 With --thread it names or renames that thread, and the sidebar shows the new name at once.\n--model <model>  The model the turn runs on: opus, sonnet or haiku (the gateway's pinned Opus, Sonnet or\n                 Haiku), or fireworks:<model> for an open-weight model on Fireworks, by its id or its last part\n                 (fireworks:kimi-k3, or fireworks alone for your default; the simple UI's model picker lists\n                 yours). The thread keeps it: follow-ups without --model run on it too, and one with --model\n                 switches it from that turn on (--model sonnet takes a Fireworks thread back to Claude).\n                 Vercel AI Gateway takes vercel:<provider/model> and uses your connected key.\n                 codex:<model> (e.g. codex:gpt-6.2-sol, or codex alone for Codex's default; termag models <box>\n                 lists them) runs the turn on Codex on that GPT model (needs Codex on for you, and a box agent\n                 that runs asks on Codex); like Fireworks, one that can't run is refused (codex_unavailable),\n                 never run on Claude. Without it, the thread's model; a new thread starts on termag's default\n                 for your asks when one is set for you (it may be a Fireworks or Vercel model), unless the chat\n                 that asked runs on Fireworks, Codex or Vercel, or the project on Fireworks or Vercel, which it\n                 then starts on; else (asked from a chat) that chat's model, else the project's, else the box's\n                 default; pass --model opus for a task that needs Claude. A model taken this way that the box\n                 can't run is not used, and termag says why. With --new-box the new project starts on a Claude\n                 tier too. An orchestrator or box agent too old for a Claude tier runs the ask anyway, on its\n                 default, and says --model was ignored. A Fireworks ask is never run on Claude instead: one\n                 that can't run as asked is refused with the reason (fireworks_unavailable; on an orchestrator\n                 too old for --model the CLI cancels it and exits 1).\n--effort <level>  The effort the turn runs at: low, medium, high, xhigh or max (Claude Code's --effort), or\n                 default to clear the thread's. The thread keeps it, as it keeps --model, and a follow-up at\n                 another effort waits for a turn of its own. A Fireworks model takes none (refused, exit 1);\n                 termag models lists what each model takes. Without it, the thread's, else the model's\n                 default. Behind effort-choice-enabled: off, or on an older box agent, the ask runs at the\n                 default and says --effort was ignored.\n--update-pr <n>  The pull request to publish to: <n>, <owner>/<name>#<n> or its github.com URL. Without it, a run\n                 whose branch builds on exactly one open pull request you opened publishes there anyway; name one\n                 when it builds on a stack of yours, or to override. It must be open, in the project's repository\n                 (not a fork), not a base branch, and opened by you (or a termag-<you>/… branch). A push that is not a\n                 fast-forward of it is refused. The thread keeps it: follow-ups publish there too.\n--new-box        Ask on a box of its own: makes <box> and <project> for this ask when they are not there yet\n                 (an existing one is used as it is), waits for the box, then asks. The box is sized like any\n                 (--size, else the repositories' .termag/environment.json, the largest of them, else your default)\n                 with a disk of --disk GB (50 to 300, else the repositories' diskGiB, else the configured default),\n                 is always with termag setup on (a repository's \"setupEnabled\": false is overridden, and said: the run needs it),\n                 stopped when idle and never hibernated, and is recorded as made for the thread; the simple UI\n                 shows only its asks. --timeout covers the wait for a new box too.\n--from <src>     What the project starts from: another project (<box>/<project>), a template or a GitHub URL.\n                 Give it once per repository the task needs: twice or more makes a multi-repo project of exactly\n                 those, and the ask runs in one of them, :<repo> on the target, else the first --from's. None is\n                 an empty project. Each extra repository costs clone time and can raise the box size. A multi-repo\n                 project that is already there is asked as it is, no --from needed: :<repo>, else its first.\n--environment <name>  Instead of --from: the project holds that environment's repositories,\n                 and the new box is sized by its definition (--size still wins). The ask runs in its first\n                 repository, or :<repo>.\n--no-notify      Don't tell this session when the ask finishes. By default termag does, once, when nothing is\n                 waiting on it (with --no-wait, say): a chat gets a [termag] notice as its next turn, an agent pane\n                 has it typed in once it is idle. The notice has the state, ids, PR and publish outcome, never the reply.\n--find <title>   The sessions and ask threads of yours that termag shows by that title (the sidebar's name for\n                 them: Claude's title for a session, an ask thread's --title), each with the target to ask and,\n                 for a thread, the --thread that talks to that same session. Every word must match; case is ignored.",
		Options: []OptionSpec{
			{Name: "title", String: true},
			{Name: "model", String: true},
			{Name: "effort", String: true},
			{Name: "thread", String: true},
			{Name: "update-pr", String: true},
			{Name: "no-wait", String: false},
			{Name: "no-notify", String: false},
			{Name: "reply", String: true},
			{Name: "cancel", String: true},
			{Name: "inbox", String: false},
			{Name: "targets", String: false},
			{Name: "find", String: true},
			{Name: "timeout", String: true},
			{Name: "new-box", String: false},
			{Name: "size", String: true},
			{Name: "disk", String: true},
			{Name: "from", String: true, Multiple: true},
			{Name: "environment", String: true},
		},
	},
	{
		Name:    "chat read",
		Summary: "Read the conversation text for a Termag chat URL",
		Usage:   "termag chat read <Termag chat URL> [--approval <id>] [--json]",
		MaxArgs: 1,
		Details: "Copy the chat URL (…/p/<project>?ws=<workstream>), from the desktop chat or Phone view (…/m/p/…). Without ws, read main.\nA signed-in device can read chats it can open in Termag. On a box, open the printed link\nin a browser as the box owner and approve, then rerun with the printed --approval ID.\nThe approval lets this box read just that chat for five minutes. Reading uses available\nhistory without waking the chat's box. JSON includes messages, stored and incomplete.",
		Options: []OptionSpec{
			{Name: "approval", String: true},
		},
	},
	{
		Name:    "send",
		Summary: "Send a message into one of your own chat sessions, on any of your boxes",
		Usage:   "termag send <target> (<text> | -) [--no-reply] [--re <id>] [--from <label>] [--reply-to <target>] [--no-wake]\n       termag send --find <words> (<text> | -) [options]\n       termag send --address",
		MaxArgs: 2,
		Details: "The message goes in as your own prompt: the session runs it at its normal tier and with its approvals,\nexactly as if you had typed it. It steers into a running turn, or queues behind it, as your chat's Enter does\n(Settings, Chat). A session whose box is parked is woken. Only your own chat sessions: not a shared one, not a\nterminal pane.\n\nTargets:\n  <box>/<project>[@<workstream>]   a session by name (main when no workstream is named)\n  ws:<workstream id>               a session by id: what --address prints and replies use\n  ask:<thread>                     an ask thread's chat\n  self                             the session this runs in\n  --find <words>                   your chat session whose title or address holds every word; several matches\n                                   are listed (exit 3), never guessed\n\nThe text is one argument, or `-` to read it from stdin. Text that starts with a dash goes after `--`.\n\nThe session receives:\n  <termag-message id=\"<id>\" from=\"<label>\" sender=\"ws:<your session>\" reply=\"expected\">\n  <body>\n  …your text…\n  </body>\n  <reply-with>termag send ws:<your session> --re <id> \"<your reply>\"</reply-with>\n  </termag-message>\n\n--no-reply        An FYI: the message says no reply is needed (reply=\"none\", no <reply-with>).\n--re <id>         This is a reply to message <id>: it joins that conversation, one hop on.\n--from <label>    Who it says it is from (at most 80 characters). From a session it is the session's\n                  title; from a laptop, \"your laptop\".\n--reply-to <t>    Where a reply goes, instead of the session this runs in. From a laptop, or anywhere termag\n                  can't check the session, there is no reply address without it, and the message says so.\n--no-wake         Don't start a parked box: refuse (box_parked) instead.\n--address         Print this session's own address, to hand out.\n\nPrints the message's id and what the session did with it: started a turn, queued behind the running one, went\ninto the running turn, or waits for its box to wake.",
		Options: []OptionSpec{
			{Name: "no-reply", String: false},
			{Name: "re", String: true},
			{Name: "from", String: true},
			{Name: "reply-to", String: true},
			{Name: "no-wake", String: false},
			{Name: "find", String: true},
			{Name: "address", String: false},
		},
	},
	{
		Name:    "launch",
		Summary: "Start a new session of your own from the one this runs in, with a title and a first prompt",
		Usage:   "termag launch --title <title> (<prompt> | -)",
		MaxArgs: 1,
		Details: "Starts a real new session, as New session in the web app would: a new checkout of the project this\nsession is in, on the box Runs on: Auto picks (your own box when Auto would make a new one), on this\nsession's model where it has one (else the default), titled --title as if you had renamed it. The prompt\nis its first message, sent as yours once the session is up.\n\nIt answers at once, before the box wakes or the clone finishes, and prints the new session's address,\nws:<workstream id>, which termag send takes. With --json it prints an object with the address,\nworkstreamId, projectId, projectName and workstream, and where and on what model it started.\n\nThe new session is yours, not this one's agent: it reports nothing back, is not listed under this\nsession, and goes on if this one ends. To hear from it, termag send it a message that asks for a reply.\n\nIt starts read-only, whatever this session's access, and on a Claude model when this session runs Codex\n(which termag runs only with Full access). To give it Full access, open it in termag and trust it there.\n\nRun it from a chat turn or an agent pane on your box. The prompt is one argument, or `-` to read it\nfrom stdin. A prompt that starts with a dash goes after `--`.\n\nExample:\n  termag launch --title \"Fix the flaky login test\" \"The e2e login test fails one run in five; find out why\"",
		Options: []OptionSpec{
			{Name: "title", String: true},
		},
	},
	{
		Name:    "space ls",
		Summary: "List the spaces you (or this box) can reach, or the files in one",
		Usage:   "termag space ls [space[:prefix]] [--mine]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "mine", String: false},
		},
	},
	{
		Name:    "space get",
		Summary: "Download a file, or a folder with -r",
		Usage:   "termag space get <space:path> [dest] [-r] [--mine]",
		MaxArgs: 2,
		Options: []OptionSpec{
			{Name: "recursive", String: false, Short: "r"},
			{Name: "mine", String: false},
		},
	},
	{
		Name:    "space url",
		Summary: "Print a browser link to a file; it opens for anyone who can read the space, or everyone on termag once shared",
		Usage:   "termag space url <space:path> [--mine]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "mine", String: false},
		},
	},
	{
		Name:    "space share",
		Summary: "Share a file read-only with everyone signed in to termag (needs editor or owner)",
		Usage:   "termag space share <space:path> [--mine]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "mine", String: false},
		},
	},
	{
		Name:    "space unshare",
		Summary: "Make a shared file private again: only the space's members can open it",
		Usage:   "termag space unshare <space:path> [--mine]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "mine", String: false},
		},
	},
	{
		Name:    "space put",
		Summary: "Upload a file, or a folder with -r; refused (exit 6) if it changed since you read it",
		Usage:   "termag space put <local> <space:path> [-r] [--mine] [--if-match <etag> | --if-new | --force]",
		MaxArgs: 2,
		Details: "With -r the folder's contents go to <space:path>, not a folder of its name under it:\n  termag space put -r dist team:site        # dist/a.html is team:site/a.html\n  termag space put -r dist team:site/dist/  # dist/a.html is team:site/dist/a.html\nA single file put to a path ending in / keeps its name there.\nWith no space: named, a session with Project files saves there, and --mine saves to My files:\n  termag space put shot.png screenshots/         # Project files ($TERMAG_SPACE)\n  termag space put --mine notes.md notes/        # My files ($TERMAG_MY_FILES)",
		Options: []OptionSpec{
			{Name: "recursive", String: false, Short: "r"},
			{Name: "mine", String: false},
			{Name: "if-match", String: true},
			{Name: "if-new", String: false},
			{Name: "force", String: false},
		},
	},
	{
		Name:    "space rm",
		Summary: "Delete a file, or a folder with -r (old versions are kept); a file you read is checked first",
		Usage:   "termag space rm <space:path> [-r] [--mine] [--force]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "recursive", String: false, Short: "r"},
			{Name: "mine", String: false},
			{Name: "force", String: false},
		},
	},
	{
		Name:    "space mv",
		Summary: "Move or rename a file or folder (folders end in /); a file you read is checked first",
		Usage:   "termag space mv <space:from> <space:to> [--mine] [--force]",
		MaxArgs: 2,
		Options: []OptionSpec{
			{Name: "mine", String: false},
			{Name: "force", String: false},
		},
	},
	{
		Name:    "space create",
		Summary: "Create a space; you become its owner",
		Usage:   "termag space create <name> [--description <text>]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "description", String: true},
		},
	},
	{
		Name:    "space members",
		Summary: "List or change a space's members",
		Usage:   "termag space members <space> [add <email> <owner|editor|viewer> | rm <email>]",
		MaxArgs: 4,
		Options: nil,
	},
	{
		Name:    "space boxes",
		Summary: "List or change the boxes that can reach a space",
		Usage:   "termag space boxes <space> [add <box> | rm <box>]",
		MaxArgs: 3,
		Options: nil,
	},
	{
		Name:    "space slack",
		Summary: "Link Slack channels to a space, and manage its Slack (owners); not `space link`, which is `space url`",
		Usage:   "termag space slack status <space>\n       termag space slack channels [query]\n       termag space slack link <space> <#channel|id> [--runner-box <box> | --new-box]\n       termag space slack link <space> --create <name> [--private] [--invite-members] [--runner-box <box> | --new-box]\n       termag space slack unlink <space> <#channel|id> [--archive]\n       termag space slack pause|resume|disable <space>\n       termag space slack runner <space> offer <email> | accept [--runner-box <box> | --new-box] | cancel",
		MaxArgs: 4,
		Details: "Every link and unlink shows a preview first (who in the channel is not a member of the space) and asks;\npass --yes when no terminal is attached. The first link turns Slack on for the space with you as its\nrunner, on --runner-box <box> (one of yours) or a new small box (--new-box, the default).\nA channel is #name, a Slack id (C0123ABCD) or <#C0123ABCD|name>. You must be a member of the channel,\npublic or private, as from Slack; a private channel also needs termag in it (`/invite @termag` there first).\nFrom Slack: `/termag link <space>` in the channel.",
		Options: []OptionSpec{
			{Name: "runner-box", String: true},
			{Name: "new-box", String: false},
			{Name: "create", String: true},
			{Name: "private", String: false},
			{Name: "invite-members", String: false},
			{Name: "archive", String: false},
		},
	},
	{
		Name:    "comment list",
		Summary: "List the comment threads on a page in a space, with their replies",
		Usage:   "termag comment list <space:path> [--open | --resolved] [--json]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "open", String: false},
			{Name: "resolved", String: false},
		},
	},
	{
		Name:    "comment outline",
		Summary: "List the parts of an HTML page a comment can be on: its elements with an id, and its headings",
		Usage:   "termag comment outline <space:path> [--json]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "comment add",
		Summary: "Comment on part of a page: the element with an id (--on), or a passage of its text (--quote)",
		Usage:   "termag comment add <space:path> <text|-> (--on <id> | --quote <text>) [--json]",
		MaxArgs: 2,
		Details: "termag comment outline lists the anchors a page has, each a line quoted for the shell: pass one exactly as\nshown. Give `-` as the text to read it from stdin (keep other people's words off the command line).\n  termag comment add plans:plan.html --on='rollout' 'M3 has no budget owner yet.'\n  termag comment add plans:plan.html --quote='go deaf' - < reply.txt",
		Options: []OptionSpec{
			{Name: "on", String: true},
			{Name: "quote", String: true},
		},
	},
	{
		Name:    "comment reply",
		Summary: "Reply in a comment thread (the id of its first comment, or of any reply in it)",
		Usage:   "termag comment reply <space> <id> <text|-> [--json]",
		MaxArgs: 3,
		Options: nil,
	},
	{
		Name:    "comment resolve",
		Summary: "Resolve a comment thread: the page answers it",
		Usage:   "termag comment resolve <space> <id> [--json]",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "comment reopen",
		Summary: "Reopen a resolved comment thread",
		Usage:   "termag comment reopen <space> <id> [--json]",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "space memory",
		Summary: "Load and change a space's shared agent memory (.termag/)",
		Usage:   "termag space memory sync [space] [--if-older 60s]\n       termag space memory context [space] [--session <file>] [--checkout <dir>] [--refresh 60s] [--hook SessionStart|UserPromptSubmit|sessionStart]\n       termag space memory ls [space]\n       termag space memory add <space> <name> --description <text> [--note <why>] < body\n       termag space memory edit <space> <name> [--description <text>] [--note <why>] < body\n       termag space memory cat <space> <name>\n       termag space memory rm <space> <name> [--note <why>]\n       termag space memory log [space] [--since 7d]\n       termag space memory pane-claude [space] --key <project>--<workstream> [--resume]",
		MaxArgs: 3,
		Options: []OptionSpec{
			{Name: "if-older", String: true},
			{Name: "key", String: true},
			{Name: "resume", String: false},
			{Name: "description", String: true},
			{Name: "note", String: true},
			{Name: "session", String: true},
			{Name: "checkout", String: true},
			{Name: "refresh", String: true},
			{Name: "hook", String: true},
			{Name: "since", String: true},
		},
	},
	{
		Name:    "space sync",
		Summary: "Copy the spaces you (or this box) reach to ~/termag/spaces, read-only",
		Usage:   "termag space sync [space]",
		MaxArgs: 1,
		Details: "With no space, every space you reach; copies of spaces you no longer reach are removed.\nFiles over 50 MiB, and those past 1 GiB or 5000 files in a space, are not copied (--json lists them).",
		Options: nil,
	},
	{
		Name:    "handoff",
		Summary: "Hand an agent off: it writes a handoff, then its context is cleared or compacted, or the pane restarts, and the next agent starts on it",
		Usage:   "termag handoff <box>/<project>[@<workstream>] [--mode clear|compact|restart] [--agent <agent>] [--note <text>] [--wait [--timeout <seconds>]] [--yes]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "mode", String: true},
			{Name: "agent", String: true},
			{Name: "note", String: true},
			{Name: "wait", String: false},
			{Name: "timeout", String: true},
		},
	},
	{
		Name:    "automation list",
		Summary: "List your automations, with their schedule, state and next run",
		Usage:   "termag automation list [<box>|<box>/<name>]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "automation create",
		Summary: "Create an automation: a project whose prompt a fresh agent runs on a schedule; --preview shows the next runs and creates nothing",
		Usage:   "termag automation create <box>/<name> [(--every <15m|30m|1h|6h|1d|1w> [--at <HH:MM>] | --at <HH:MM> [--weekdays] | --cron \"<m h dom mon dow>\") [--tz <zone>]] [--incoming-webhook [--settle <10s|2m>]]\n       [--from <github-url|template|box/project>]\n       [--model <model>] [--effort <level>] [--tier full|read] [--max-minutes <n>] [--no-pr] [--wake-box] [--space <name>]\n       [--alert-prefix <text>] [--alert-regex <re>] [--alert-to dm|project|<channel-id>] [--no-health-alerts] [--webhook <https-url>]\n       [--paused] [--preview] <prompt|->",
		MaxArgs: 2,
		Details: "--incoming-webhook gives the automation a secret URL another tool POSTs to (Jira Automation's\n\"Send web request\", an alerting tool, a script); each call is an event, and events that arrive\ntogether (within --settle, 10s by default, at most 10m) become one run whose brief carries them\nas data. The URL is printed once; `termag automation incoming-url` shows it again. With no\nschedule flags, the webhook is its only trigger. A box's own credential can't add or show one.\n\n--model <model> is what its runs start on: opus, sonnet or haiku, or fireworks:<model> for an open-weight\nmodel on Fireworks (fireworks:kimi-k3, a full model ID, or fireworks alone for your default).\nUse vercel:<provider/model> to run on Vercel AI Gateway with your connected key.\nWithout it, Sonnet. An edit changes the next run. A run already going keeps\nits own. default on an edit goes back to Sonnet.\n--effort <level> is what its chat turns run at: low, medium, high, xhigh or max, or default for\n  the model's own; one its model takes (a Fireworks model takes none; termag models lists them).\n  Behind effort-choice-enabled: off, it is not kept and termag says so.\n\n--space <name> attaches the automation to a space you can write to (editor or owner). Its files\nlive in <space>:.termag/automations/<automation id>/, a folder fixed by its id: a rename never\nmoves it, and it is not space memory (agents in the space don't load it).\n\nThe folder holds README.md, memory/MEMORY.md, state.json and runs/<run>.md only while\nautomation-space-folder-enabled is on for the owner. With it off, only the notes file\n(memory/MEMORY.md) is mirrored.\n\nAlerts are sent by the orchestrator, so they arrive with your laptop off (automation-alerts-enabled).\n--alert-prefix pings you when a finished run's STATUS summary starts with the text (BLOCKER:);\n--alert-regex when it matches the pattern (`re` or `/re/i`; checked when saved).\n--alert-to is where keyword and health alerts go: dm (your Slack DM, the default), project (the\nproject's Slack channel) or a channel id (C…, from the channel's details in Slack).\nHealth alerts name the cause of every pause (failed runs in a row, timeouts among them, the box\ngone) and the first run skipped because the box was unavailable; --no-health-alerts turns them off.\n--webhook POSTs run.done, run.failed and automation.paused as JSON to an https URL, signed with\nX-Termag-Signature: t=<unix>,v1=<HMAC-SHA256 of \"<t>.<body>\">. The secret is printed once, when set.",
		Options: []OptionSpec{
			{Name: "every", String: true},
			{Name: "at", String: true},
			{Name: "weekdays", String: false},
			{Name: "cron", String: true},
			{Name: "tz", String: true},
			{Name: "tier", String: true},
			{Name: "model", String: true},
			{Name: "effort", String: true},
			{Name: "max-minutes", String: true},
			{Name: "no-pr", String: false},
			{Name: "wake-box", String: false},
			{Name: "space", String: true},
			{Name: "alert-prefix", String: true},
			{Name: "alert-regex", String: true},
			{Name: "alert-to", String: true},
			{Name: "no-health-alerts", String: false},
			{Name: "webhook", String: true},
			{Name: "from", String: true},
			{Name: "paused", String: false},
			{Name: "preview", String: false},
			{Name: "incoming-webhook", String: false},
			{Name: "settle", String: true},
		},
	},
	{
		Name:    "automation show",
		Summary: "Show an automation: its schedule, space folder, next runs and last runs with their state",
		Usage:   "termag automation show <automation> [--runs <n>]",
		MaxArgs: 1,
		Options: []OptionSpec{
			{Name: "runs", String: true},
		},
	},
	{
		Name:    "automation edit",
		Summary: "Change an automation's schedule, prompt, name, space or settings; any change clears a pause",
		Usage:   "termag automation edit <automation> [(--every <15m|30m|1h|6h|1d|1w> [--at <HH:MM>] | --at <HH:MM> [--weekdays] | --cron \"<m h dom mon dow>\") [--tz <zone>]] [--prompt <text|->] [--name <new-name>]\n       [--model <model>|default] [--effort <level>|default] [--tier full|read] [--max-minutes <n>] [--pr|--no-pr] [--wake-box|--no-wake-box]\n       [--space <name>|--no-space]\n       [--alert-prefix <text>] [--alert-regex <re>] [--alert-to dm|project|<channel-id>] [--no-health-alerts] [--webhook <https-url>] [--no-alert] [--health-alerts] [--no-webhook]",
		MaxArgs: 1,
		Details: "--model <model> is what its runs start on: opus, sonnet or haiku, or fireworks:<model> for an open-weight\nmodel on Fireworks (fireworks:kimi-k3, a full model ID, or fireworks alone for your default).\nUse vercel:<provider/model> to run on Vercel AI Gateway with your connected key.\nWithout it, Sonnet. An edit changes the next run. A run already going keeps\nits own. default on an edit goes back to Sonnet.\n--effort <level> is what its chat turns run at: low, medium, high, xhigh or max, or default for\n  the model's own; one its model takes (a Fireworks model takes none; termag models lists them).\n  Behind effort-choice-enabled: off, it is not kept and termag says so.\n\n--space <name> attaches the automation to a space you can write to (editor or owner). Its files\nlive in <space>:.termag/automations/<automation id>/, a folder fixed by its id: a rename never\nmoves it, and it is not space memory (agents in the space don't load it).\n\nThe folder holds README.md, memory/MEMORY.md, state.json and runs/<run>.md only while\nautomation-space-folder-enabled is on for the owner. With it off, only the notes file\n(memory/MEMORY.md) is mirrored.\n\nAlerts are sent by the orchestrator, so they arrive with your laptop off (automation-alerts-enabled).\n--alert-prefix pings you when a finished run's STATUS summary starts with the text (BLOCKER:);\n--alert-regex when it matches the pattern (`re` or `/re/i`; checked when saved).\n--alert-to is where keyword and health alerts go: dm (your Slack DM, the default), project (the\nproject's Slack channel) or a channel id (C…, from the channel's details in Slack).\nHealth alerts name the cause of every pause (failed runs in a row, timeouts among them, the box\ngone) and the first run skipped because the box was unavailable; --no-health-alerts turns them off.\n--webhook POSTs run.done, run.failed and automation.paused as JSON to an https URL, signed with\nX-Termag-Signature: t=<unix>,v1=<HMAC-SHA256 of \"<t>.<body>\">. The secret is printed once, when set.\n--no-alert clears the prefix and the regex; --no-webhook removes the webhook and its secret.\n\n--space with another space leaves the files in the old one where they are: the orchestrator\ndoes not copy them. --no-space detaches it; its files stay in the space.",
		Options: []OptionSpec{
			{Name: "every", String: true},
			{Name: "at", String: true},
			{Name: "weekdays", String: false},
			{Name: "cron", String: true},
			{Name: "tz", String: true},
			{Name: "tier", String: true},
			{Name: "model", String: true},
			{Name: "effort", String: true},
			{Name: "max-minutes", String: true},
			{Name: "no-pr", String: false},
			{Name: "wake-box", String: false},
			{Name: "space", String: true},
			{Name: "alert-prefix", String: true},
			{Name: "alert-regex", String: true},
			{Name: "alert-to", String: true},
			{Name: "no-health-alerts", String: false},
			{Name: "webhook", String: true},
			{Name: "prompt", String: true},
			{Name: "name", String: true},
			{Name: "pr", String: false},
			{Name: "no-wake-box", String: false},
			{Name: "no-space", String: false},
			{Name: "no-alert", String: false},
			{Name: "health-alerts", String: false},
			{Name: "no-webhook", String: false},
		},
	},
	{
		Name:    "automation pause",
		Summary: "Pause an automation: no scheduled runs until it is resumed (Run now still works)",
		Usage:   "termag automation pause <automation>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "automation resume",
		Summary: "Resume a paused automation, from its next occurrence (missed ones are not owed)",
		Usage:   "termag automation resume <automation>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "automation run",
		Summary: "Run an automation now, as its Run now button does",
		Usage:   "termag automation run <automation>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "automation stop",
		Summary: "Stop a live run of an automation",
		Usage:   "termag automation stop <automation> <run>",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "automation rm",
		Summary: "Delete an automation: its project is archived and its runs stop; the run history stays",
		Usage:   "termag automation rm <automation> [--yes]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "automation incoming-add",
		Summary: "Give an automation an incoming webhook: a secret URL whose calls start runs; the URL is printed once",
		Usage:   "termag automation incoming-add <automation> [--settle <10s|2m>]",
		MaxArgs: 1,
		Details: "--incoming-webhook gives the automation a secret URL another tool POSTs to (Jira Automation's\n\"Send web request\", an alerting tool, a script); each call is an event, and events that arrive\ntogether (within --settle, 10s by default, at most 10m) become one run whose brief carries them\nas data. The URL is printed once; `termag automation incoming-url` shows it again. With no\nschedule flags, the webhook is its only trigger. A box's own credential can't add or show one.",
		Options: []OptionSpec{
			{Name: "settle", String: true},
		},
	},
	{
		Name:    "automation incoming-url",
		Summary: "Show an incoming webhook's whole URL, with its secret",
		Usage:   "termag automation incoming-url <automation> [<trigger>]",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "automation incoming-rotate",
		Summary: "Give an incoming webhook a new secret: the old URL stops working at once, and the new one is printed",
		Usage:   "termag automation incoming-rotate <automation> [<trigger>]",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "automation incoming-revoke",
		Summary: "Revoke an incoming webhook's URL: its calls answer 404 until a rotate; its events stay",
		Usage:   "termag automation incoming-revoke <automation> [<trigger>]",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "automation incoming-rm",
		Summary: "Remove an incoming webhook trigger and its secret; its events stay",
		Usage:   "termag automation incoming-rm <automation> [<trigger>]",
		MaxArgs: 2,
		Options: nil,
	},
	{
		Name:    "automation events",
		Summary: "List what arrived at an automation's incoming webhooks, and whether each started a run, merged or was skipped",
		Usage:   "termag automation events <automation> [--run <run>]",
		MaxArgs: 1,
		Details: "With --run, the events of that run, oldest first, as its brief had them. --json adds their whole payloads. From a box, which is what a run uses, the text the sender chose is left out: it gets each event's outcome and size.",
		Options: []OptionSpec{
			{Name: "run", String: true},
		},
	},
	{
		Name:    "process list",
		Summary: "List the agent processes in your spaces",
		Usage:   "termag process list [--space <space>]",
		MaxArgs: 0,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.",
		Options: []OptionSpec{
			{Name: "space", String: true},
		},
	},
	{
		Name:    "process create",
		Summary: "Create an agent process in a project files space",
		Usage:   "termag process create <space>:<slug>",
		MaxArgs: 1,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.\n<slug>: 1-40 lowercase letters, digits and dashes. Its documents go in .termag/processes/<slug>/ in the space,\n  its roles in roles/<role>.md there (a step on topic agent.<role> needs one).",
		Options: nil,
	},
	{
		Name:    "process show",
		Summary: "Show an agent process and its versions, or with --attempt, an agent step's instance",
		Usage:   "termag process show <process> | termag process show --attempt <id> --lease <token>",
		MaxArgs: 1,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.\nWith --attempt and --lease (an agent step's, from its brief): the step's instance, its variables, current steps and records.",
		Options: []OptionSpec{
			{Name: "attempt", String: true},
			{Name: "lease", String: true},
		},
	},
	{
		Name:    "process propose",
		Summary: "Propose a hand-written BPMN file in the space as a new version, and check it",
		Usage:   "termag process propose <process> <path> [--summary <text>]",
		MaxArgs: 2,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.\n<path>: the .bpmn file in the process's space. The orchestrator gives its process the engine key, keeps the exact bytes in\n  proposals/<n>/process.bpmn, runs the checker and prints its result and the element diff against the deployed version.\nNothing deploys until the person who proposed it approves it: termag process approve <process> <n> --approve.",
		Options: []OptionSpec{
			{Name: "summary", String: true},
		},
	},
	{
		Name:    "process approve",
		Summary: "Confirm a version you proposed: preview its diff, or approve and deploy it with --approve",
		Usage:   "termag process approve <process> <version> [--approve]",
		MaxArgs: 2,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.\nWithout --approve: the checker result and the diff, and nothing changes. With it: approves the version (your confirming the diff\n  is the approval), deploys it, and writes the laid-out copy to versions/<n>/process.bpmn. New instances start on it;\n  running instances stay on their version. Only the person who proposed a version can approve it this way.",
		Options: []OptionSpec{
			{Name: "approve"},
		},
	},
	{
		Name:    "process start",
		Summary: "Start an instance of a process's deployed version by hand",
		Usage:   "termag process start <process> [--key <business key>] [--vars <json object>]",
		MaxArgs: 1,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.\nThe start is kept as a manual record of the process. --vars: process variables, e.g. --vars '{\"severity\":\"high\"}'.",
		Options: []OptionSpec{
			{Name: "key", String: true},
			{Name: "vars", String: true},
		},
	},
	{
		Name:    "process input",
		Summary: "Add a record to a process's project by hand: it may start an instance or end a wait",
		Usage:   "termag process input <process> --kind <kind> [--keys <type:value>,...] [--entities <type:value>,...] [--file <json>|-] [--summary <text>] [--dedupe <key>]",
		MaxArgs: 1,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nAdding a record needs an editor or owner of the process's project, as a person: from `termag` signed in on a laptop, not a\n  box's own credential or a sign-in made on a box.\nThe record belongs to the process's project, as any input's record does: each of the project's processes with a message start named\n  <process>/<kind> starts an instance, and a wait of any of them on the message <kind>/<type>:<value> (e.g. ci-result/sha:${sha}) ends for a record with that key. With neither, it is held, and a wait that\n  opens for it later gets it. --file: the record's body, a JSON file of at most 64 KiB (- reads stdin). The same kind, keys and\n  body twice in a project is one record; --dedupe names it yourself.",
		Options: []OptionSpec{
			{Name: "kind", String: true},
			{Name: "keys", String: true, Multiple: true},
			{Name: "entities", String: true, Multiple: true},
			{Name: "file", String: true},
			{Name: "summary", String: true},
			{Name: "dedupe", String: true},
		},
	},
	{
		Name:    "process instances",
		Summary: "List a process's running instances and the version each runs",
		Usage:   "termag process instances <process>",
		MaxArgs: 1,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.",
		Options: nil,
	},
	{
		Name:    "process suspend",
		Summary: "Suspend a process: no new instances, and running ones stop at their next step",
		Usage:   "termag process suspend <process> [--reason <text>]",
		MaxArgs: 1,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.\nEvery version of the definition and every instance is suspended. Reversible, and nothing is lost: termag process resume.",
		Options: []OptionSpec{
			{Name: "reason", String: true},
		},
	},
	{
		Name:    "process resume",
		Summary: "Resume a suspended process and its instances",
		Usage:   "termag process resume <process>",
		MaxArgs: 1,
		Details: "Agent processes: BPMN processes the engine runs, behind agent-processes-enabled.\nA process is named as <space>:<slug> (its project files space and slug) or by its id. Every command first asks the orchestrator\n  whether agent processes are on for you (the flag, and a process engine configured there).\nViewers of the space read; creating, proposing, approving, starting, suspending and resuming need an editor or owner, as a person:\n  from `termag` signed in on a laptop (`termag login`), not a box's own credential or a sign-in made on a box.\nOnly a person resumes a process.",
		Options: nil,
	},
	{
		Name:    "process needs-you",
		Summary: "List what agent processes are waiting on you for",
		Usage:   "termag process needs-you",
		MaxArgs: 0,
		Details: "Needs-you: what agent processes wait on you for, across the projects where you are an\n  editor or owner: questions (BPMN user tasks), agent steps asking a person, failed steps, and processes to look at.\nAn item is named as `termag process needs-you` prints it: task:<id> or incident:<id>. Only a person acts on one: from `termag`\n  signed in on a laptop, not a box's own credential or a sign-in made on a box. Your role in the project now is what counts.\nItems forwarded to you come first, then by priority and due date.",
		Options: nil,
	},
	{
		Name:    "process answer",
		Summary: "Answer a question or an agent step's ask from Needs-you",
		Usage:   "termag process answer <item> [<choice>] [--text <your words>] [--note <text>]",
		MaxArgs: 2,
		Details: "Needs-you: what agent processes wait on you for, across the projects where you are an\n  editor or owner: questions (BPMN user tasks), agent steps asking a person, failed steps, and processes to look at.\nAn item is named as `termag process needs-you` prints it: task:<id> or incident:<id>. Only a person acts on one: from `termag`\n  signed in on a laptop, not a box's own credential or a sign-in made on a box. Your role in the project now is what counts.\nA question takes one of its answers; --note is kept as a record, never as the answer. An agent step takes one of its\n  choices or --text in your words (or both), and resumes with it. An answer that comes after the item ended (its deadline\n  took the default) is kept as a late-answer record on its instance, which later steps see; nothing else runs. Only\n  someone the question was for when it opened, who still has that role, can answer it late.",
		Options: []OptionSpec{
			{Name: "text", String: true},
			{Name: "note", String: true},
		},
	},
	{
		Name:    "process delegate",
		Summary: "Hand a Needs-you item to one member who could answer it, or give it back",
		Usage:   "termag process delegate <item> <email> | termag process delegate <item> --release",
		MaxArgs: 2,
		Details: "Needs-you: what agent processes wait on you for, across the projects where you are an\n  editor or owner: questions (BPMN user tasks), agent steps asking a person, failed steps, and processes to look at.\nAn item is named as `termag process needs-you` prints it: task:<id> or incident:<id>. Only a person acts on one: from `termag`\n  signed in on a laptop, not a box's own credential or a sign-in made on a box. Your role in the project now is what counts.\nThe member must be able to answer it (an editor or owner of the project, as the item needs). While it is theirs, only\n  they or a project owner answer it.",
		Options: []OptionSpec{
			{Name: "release"},
		},
	},
	{
		Name:    "process forward",
		Summary: "Point a member at a Needs-you item, with a note",
		Usage:   "termag process forward <item> <email> [--note <text>]",
		MaxArgs: 2,
		Details: "Needs-you: what agent processes wait on you for, across the projects where you are an\n  editor or owner: questions (BPMN user tasks), agent steps asking a person, failed steps, and processes to look at.\nAn item is named as `termag process needs-you` prints it: task:<id> or incident:<id>. Only a person acts on one: from `termag`\n  signed in on a laptop, not a box's own credential or a sign-in made on a box. Your role in the project now is what counts.\nIt heads their Needs-you; anyone who could answer it still can.",
		Options: []OptionSpec{
			{Name: "note", String: true},
		},
	},
	{
		Name:    "process set",
		Summary: "Set a process variable from an agent step, kept when the step completes",
		Usage:   "termag process set <name> <value> --attempt <id> --lease <token>",
		MaxArgs: 2,
		Details: "An agent step's tool, for the run on the box: name the attempt and its lease as\n  the step's brief gives them, with --attempt and --lease (or TERMAG_PROCESS_ATTEMPT and TERMAG_PROCESS_LEASE).\nIt works only from the box the attempt's run is on, while the attempt is live; after result or ask the step is over.\n<value> is JSON when it parses as JSON (a number, true, an object), else text.",
		Options: []OptionSpec{
			{Name: "attempt", String: true},
			{Name: "lease", String: true},
		},
	},
	{
		Name:    "process link",
		Summary: "Link something an agent step made (a PR, a doc) as an output record",
		Usage:   "termag process link <url> [--summary <text>] --attempt <id> --lease <token>",
		MaxArgs: 1,
		Details: "An agent step's tool, for the run on the box: name the attempt and its lease as\n  the step's brief gives them, with --attempt and --lease (or TERMAG_PROCESS_ATTEMPT and TERMAG_PROCESS_LEASE).\nIt works only from the box the attempt's run is on, while the attempt is live; after result or ask the step is over.",
		Options: []OptionSpec{
			{Name: "summary", String: true},
			{Name: "attempt", String: true},
			{Name: "lease", String: true},
		},
	},
	{
		Name:    "process result",
		Summary: "Complete an agent step with one of its declared outcomes",
		Usage:   "termag process result <outcome> [--why <text>] --attempt <id> --lease <token>",
		MaxArgs: 1,
		Details: "An agent step's tool, for the run on the box: name the attempt and its lease as\n  the step's brief gives them, with --attempt and --lease (or TERMAG_PROCESS_ATTEMPT and TERMAG_PROCESS_LEASE).\nIt works only from the box the attempt's run is on, while the attempt is live; after result or ask the step is over.\nOnly an outcome the step declares (its brief lists them) is accepted; the process routes on it.\n--why says why you chose that outcome, in one to three sentences of plain text (at most 500 characters): people\n  read it on the instance page as your words, and the next step's brief carries it. A step with two or more\n  outcomes needs it, and a result without it is refused; with one outcome it's optional.",
		Options: []OptionSpec{
			{Name: "why", String: true},
			{Name: "attempt", String: true},
			{Name: "lease", String: true},
		},
	},
	{
		Name:    "process ask",
		Summary: "Ask a person from an agent step; it resumes in the same session with their answer",
		Usage:   "termag process ask --question <text> [--evidence <text>] [--recommendation <text>] [--choice <choice>]... --attempt <id> --lease <token>",
		MaxArgs: 0,
		Details: "An agent step's tool, for the run on the box: name the attempt and its lease as\n  the step's brief gives them, with --attempt and --lease (or TERMAG_PROCESS_ATTEMPT and TERMAG_PROCESS_LEASE).\nIt works only from the box the attempt's run is on, while the attempt is live; after result or ask the step is over.\nThe step stops at a needs_person incident until one of the space's editors or owners answers; then it runs again in\n  this session with the answer in its brief. At most 3 asks per step: a fourth fails the step for a person to look at.",
		Options: []OptionSpec{
			{Name: "question", String: true},
			{Name: "evidence", String: true},
			{Name: "recommendation", String: true},
			{Name: "choice", String: true, Multiple: true},
			{Name: "attempt", String: true},
			{Name: "lease", String: true},
		},
	},
	{
		Name:    "bug report",
		Summary: "Report a termag bug: a termag command or feature that behaved wrongly",
		Usage:   "termag bug report --title <title> [--severity low|medium|high] [--area <area>] [--command <command>] [--error-file <path>] [--agent <agent>] [--model <model>] - < body.md",
		MaxArgs: 1,
		Details: "The body is Markdown on stdin (`-`): what you ran, what you expected, what happened.\nAreas: spaces, asks, publish, boxes, chat, cli, broker, other (default other). Severity defaults to medium.\n--command is the termag command that went wrong; --error-file a file with its error output (the last 20k characters are kept).\nThe CLI version, the agent and model (from the environment, or --agent / --model) and this session's project and workstream are attached.\nSecret-shaped strings (tokens, keys) are replaced with [redacted: …] before sending.\nPrints the report's id. Only admins read reports and mark duplicates.",
		Options: []OptionSpec{
			{Name: "title", String: true},
			{Name: "severity", String: true},
			{Name: "area", String: true},
			{Name: "command", String: true},
			{Name: "error-file", String: true},
			{Name: "agent", String: true},
			{Name: "model", String: true},
		},
	},
	{
		Name:    "bug list",
		Summary: "List termag bug reports, new first (admins, on their own box)",
		Usage:   "termag bug list [--status <status>[,…]|open] [--area <area>[,…]] [--severity <severity>[,…]] [--q <text>] [--limit <n>]",
		MaxArgs: 0,
		Details: "Statuses: new, triaged, duplicate, fixed, wontfix; open is new and triaged. --q searches title, body, command and error output.\nNew reports come first, then the rest, newest first; --limit (default 50, at most 500) applies after that order.\nAdmins only, on their own box: the box's own credential, checked against the owner's admin role on every call.\nEvery call is in the admin audit log, with the box.",
		Options: []OptionSpec{
			{Name: "status", String: true},
			{Name: "area", String: true},
			{Name: "severity", String: true},
			{Name: "q", String: true},
			{Name: "limit", String: true},
		},
	},
	{
		Name:    "bug show",
		Summary: "Show one termag bug report with its history (admins, on their own box)",
		Usage:   "termag bug show <id>",
		MaxArgs: 1,
		Details: "Admins only, on their own box: the box's own credential, checked against the owner's admin role on every call.\nEvery call is in the admin audit log, with the box.",
		Options: nil,
	},
	{
		Name:    "bug triage",
		Summary: "Triage a termag bug report: status, duplicate, link, note (admins, on their own box)",
		Usage:   "termag bug triage <id> [--status <status>] [--duplicate-of <id>] [--link <github issue or PR url>] [--note <text>]",
		MaxArgs: 1,
		Details: "Statuses: new, triaged, fixed, wontfix; --duplicate-of sets duplicate, pointing at the original's root.\n--link takes https://github.com/<owner>/<repo>/issues/<n> or /pull/<n>; --link '' clears it. --note goes into the history with the change.\nAdmins only, on their own box: the box's own credential, checked against the owner's admin role on every call.\nEvery call is in the admin audit log, with the box.",
		Options: []OptionSpec{
			{Name: "status", String: true},
			{Name: "duplicate-of", String: true},
			{Name: "link", String: true},
			{Name: "note", String: true},
		},
	},
	{
		Name:    "feedback",
		Summary: "Log feedback about termag that a person gave: praise, a problem, an idea",
		Usage:   "termag feedback [--kind praise|problem|idea|other] [--agent <agent>] [--model <model>] (<text> | - < feedback.md)",
		MaxArgs: 1,
		Details: "The text is the person's feedback about termag, in their words: one argument, or `-` to read it from stdin.\nText that starts with a dash goes after `--`: termag feedback -- \"- the sidebar is confusing\".\nKinds: praise, problem, idea, other (default other). At most 5000 characters.\nThe CLI version, the agent and model (from the environment, or --agent / --model) and this session's project and workstream are attached.\nSecret-shaped strings (tokens, keys) are replaced with [redacted: …] before sending.\nPrints the feedback's id. Only admins read feedback, at /admin/feedback.",
		Options: []OptionSpec{
			{Name: "kind", String: true},
			{Name: "agent", String: true},
			{Name: "model", String: true},
		},
	},
	{
		Name:    "models",
		Summary: "List the models you may pick with --model, Fireworks and Codex included where they are on for you",
		Usage:   "termag models [<box>]",
		MaxArgs: 1,
		Details: "One row per model: the agent (--agent) it runs under, where its calls go (INFERENCE), what --model\n  takes for it, and the --effort levels it takes (- for none, as on Fireworks). The list is the orchestrator's, the same as the web's model pickers, read for you: Fireworks\n  models appear when the fireworks-models flag lists them for you, Codex's GPT models with chat-codex-enabled.\n  project create takes any of them with its agent (--agent and --model); automation create|edit the\n  claude-chat ones but Codex's; termag ask the Claude tiers, Fireworks and Codex's GPT models\n  (--model codex:<id>, or codex alone for Codex's default).\n<box>  Also what an ask on that box may run on: an ask's Fireworks models and Codex's GPT models are read\n       for you and the box, as termag ask checks them. Asks on Fireworks have their own switch\n       (ask-fireworks-enabled); asks on Codex need chat-codex-enabled and a box agent that runs them\n       (ask-codex-v1), and a project capped below Full access still can't. The reason is shown when\n       there are none.",
		Options: nil,
	},
	{
		Name:    "pr attach",
		Summary: "Upload a PR body's local screenshots to GitHub and print the body with their URLs",
		Usage:   "termag pr attach <body.md> [--repo <owner/name>] | termag pr attach --check",
		MaxArgs: 1,
		Details: "Finds each image whose source is a local file, ![alt](shots/after.png) or <img src=\"shots/after.png\">,\n  relative to the body file or absolute, uploads it to GitHub as you, and prints the body with the\n  github.com/user-attachments URL in its place. URLs already in the body are left alone, so running it\n  twice is harmless. PNG, JPEG, GIF, WebP, MP4, MOV and WebM, up to 10 MiB each.\n  A video, ![demo](demo.webm) or <video src=\"demo.webm\">, is the one GitHub plays inline: the Markdown form\n  becomes the bare URL alone on its own line, the HTML form keeps its tag.\n  A file is uploaded once: the same bytes, under any name or in a rerun on the original body, get the URL they got\n  before (kept in ~/.cache/termag/pr-attachments.json, per repository).\n--repo <owner/name>: the repository the PR is in (you need push access). Default: this directory's origin remote.\nThen: termag-pr-create <dir>/title.txt <dir>/attached.md, or\n  termag-pr-body --pr <n> <dir>/attached.md > <dir>/marked.md && gh pr edit <n> --body-file <dir>/marked.md\n  (--pr reads the PR's current description and changes only the part between termag's markers,\n  keeping what anyone else added around them: a bot's overview note, preview links)\nImages in code (fenced blocks, `inline`) are left as written.\n--check: prints on (you can attach here) or off (pr-attachments-enabled is off for you, this box can't, or the orchestrator predates it); fails only when it couldn't find out.\n--json: { body, attachments: [{ path, url }] }: the URLs are there, so there is no need to run it again to list them.",
		Options: []OptionSpec{
			{Name: "repo", String: true},
			{Name: "check", String: false},
		},
	},
	{
		Name:    "environment list",
		Summary: "List your personal environments, then the shared ones (anyone can use those; admins change them)",
		Usage:   "termag environment list",
		MaxArgs: 0,
		Options: nil,
	},
	{
		Name:    "environment show",
		Summary: "Show an environment: its definition or pointer, and the repositories it resolves to now",
		Usage:   "termag environment show <name>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "environment create",
		Summary: "Create an environment from a definition (JSON, checked against docs/environment.schema.json) or a pointer to a file",
		Usage:   "termag environment create <name> (--file <path.json> | - | --pointer <owner/name>:<branch>:<path>) [--shared]",
		MaxArgs: 2,
		Details: "--file reads the definition (environment.json's JSON, with \"repos\" and \"resources\") from a file, and - from stdin.\n--pointer <owner/name>:<branch>:<path> points at a file in a repository instead, read from that branch when a box is\nmade; an empty branch is the default branch, an empty path .termag/environment.json.\nIt is personal, yours alone, unless --shared (admins only): everyone signed in may then use it, only admins\nchange it, and it must be a --pointer to a file on its repository's default branch. Then deploy from it:\n  termag project create <box>/<name> --agent claude --new-box --environment <name>",
		Options: []OptionSpec{
			{Name: "file", String: true},
			{Name: "pointer", String: true},
			{Name: "shared", String: false},
		},
	},
	{
		Name:    "environment edit",
		Summary: "Replace an environment's definition or pointer (every change is in its history; a shared one: admins only)",
		Usage:   "termag environment edit <name> (--file <path.json> | - | --pointer <owner/name>:<branch>:<path>)",
		MaxArgs: 2,
		Options: []OptionSpec{
			{Name: "file", String: true},
			{Name: "pointer", String: true},
		},
	},
	{
		Name:    "environment share",
		Summary: "Share your environment with everyone (admins only): it must point at a file on its repository's default branch",
		Usage:   "termag environment share <name>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "environment unshare",
		Summary: "Make a shared environment personal again, its owner's alone (admins only)",
		Usage:   "termag environment unshare <name>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "environment history",
		Summary: "An environment's history: every change, who made it and when, newest first",
		Usage:   "termag environment history <name>",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "environment delete",
		Summary: "Delete an environment, a shared one for everyone and by an admin (its history stays; projects made from it keep their repositories)",
		Usage:   "termag environment delete <name> [--yes]",
		MaxArgs: 1,
		Options: nil,
	},
	{
		Name:    "events",
		Summary: "Stream your boxes' state changes and your agents' status changes, until Ctrl-C",
		Usage:   "termag events [--json]",
		MaxArgs: 0,
		Details: "First the current state, one line per box and per agent session, then one line per change.\n--json prints each as a JSON object on its own line; cli/README.md, \"Events\", lists the fields.",
		Options: nil,
	},
	{
		Name:    "update",
		Summary: "Pull the termag checkout this CLI was installed from and reinstall it",
		Usage:   "termag update [--no-pull]",
		MaxArgs: 0,
		Options: []OptionSpec{
			{Name: "no-pull", String: false},
		},
	},
}

var commandAliases = map[string]string{
	"box ls":            "box list",
	"project ls":        "project list",
	"preview ls":        "preview list",
	"box terminate":     "box rm",
	"box mv":            "box rename",
	"project new":       "project create",
	"project mv":        "project rename",
	"space list":        "space ls",
	"space link":        "space url",
	"comment ls":        "comment list",
	"automation ls":     "automation list",
	"automation new":    "automation create",
	"automation delete": "automation rm",
	"environment ls":    "environment list",
	"environment rm":    "environment delete",
	"env list":          "environment list",
	"env show":          "environment show",
	"env create":        "environment create",
	"env edit":          "environment edit",
	"env share":         "environment share",
	"env unshare":       "environment unshare",
	"env history":       "environment history",
	"env delete":        "environment delete",
	"env ls":            "environment list",
	"env rm":            "environment delete",
}

const globalHelp = "Global flags:\n  --json          Machine-readable output\n  --yes           Skip confirmations\n  --host <url>    Orchestrator to use (or TERMAG_URL). Default: the production orchestrator,\n                  or this box's own orchestrator when run on a box\n  -h, --help      Show help\n  --version       Show the version\n\nExit codes: 0 ok, 1 failed, 2 usage error, 3 not found, 4 auth needed, 5 timeout."

var commandGroups = []string{
	"demo-voice",
	"automation",
	"box",
	"bug",
	"chat",
	"comment",
	"env",
	"environment",
	"pr",
	"preview",
	"process",
	"project",
	"space",
}
