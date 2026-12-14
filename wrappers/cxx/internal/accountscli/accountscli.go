// Package accountscli is `<wrapper> accounts list|add|use` for the engines
// that share Claude's account pool grammar (cdx, cgx, ckx; clx keeps its own
// command and shares the table). It only talks to the server's pool routes and
// the account choice stored for the next launch; the engine supplies its
// client, its scope and its isolated login.
package accountscli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// Spec is one engine's command.
type Spec struct {
	Engine  string // codex, grok, kimi
	Prefix  string // cdx, cgx, ckx
	Product string // Codex, Grok, Kimi
	// Secure is the host's secure flag; insecure hosts never enroll.
	Secure bool
	// Client returns the API client and this scope's pool context.
	Client func() (accountpool.Client, *accountpool.Context, error)
	// Add signs in through an isolated home and uploads the login with
	// `enroll: true`. exit is the process code on failure (0: err decides).
	Add func(ctx context.Context, args []string, stdout, stderr io.Writer) (*EnrollResult, int, error)
	// EachSession: every running launch is its own scope (Grok's private
	// homes), so `use` asks for the switch once per live session.
	EachSession bool
}

// EnrollResult is the server's answer to an enrollment upload.
type EnrollResult struct {
	AccountID      int64
	AccountLabel   string
	AccountCreated bool
}

// Usage is the command's help text.
func Usage(prefix, product string) string {
	return fmt.Sprintf(`Usage:
  %[1]s accounts [list] [--json]   Show the account pool, policy and this scope's binding
  %[1]s accounts add [args...]     Sign in another %[2]s account through an isolated login
  %[1]s accounts use <id|auto>     Choose the account: where this scope can switch, running sessions move %[3]s; else at the next launch
`, prefix, product, accountpool.LiveSwitchWhen(prefixEngine[prefix]))
}

// prefixEngine maps a command prefix to its engine.
var prefixEngine = map[string]string{"cdx": "codex", "clx": "claude", "cgx": "grok", "ckx": "kimi"}

// Run dispatches `accounts [list|add|use]`.
func Run(ctx context.Context, spec Spec, args []string, stdout, stderr io.Writer) int {
	op := "list"
	if len(args) > 0 {
		op, args = args[0], args[1:]
	}
	switch op {
	case "-h", "--help", "help":
		fmt.Fprint(stdout, Usage(spec.Prefix, spec.Product))
		return 0
	case "--json":
		return list(ctx, spec, append([]string{"--json"}, args...), stdout, stderr)
	case "list":
		return list(ctx, spec, args, stdout, stderr)
	case "add":
		return add(ctx, spec, args, stdout, stderr)
	case "use":
		return use(ctx, spec, args, stdout, stderr)
	}
	terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", "unknown subcommand: "+op)
	fmt.Fprint(stderr, Usage(spec.Prefix, spec.Product))
	return 2
}

func list(ctx context.Context, spec Spec, args []string, stdout, stderr io.Writer) int {
	asJSON := false
	for _, arg := range args {
		switch arg {
		case "--json":
			asJSON = true
		case "-h", "--help":
			fmt.Fprint(stdout, Usage(spec.Prefix, spec.Product))
			return 0
		default:
			terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", "unknown argument: "+arg)
			return 2
		}
	}
	client, pool, err := spec.Client()
	if err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", err.Error())
		return 1
	}
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	view, raw, err := poolview.Fetch(callCtx, client, pool, spec.Engine)
	if asJSON && raw != nil {
		fmt.Fprintln(stdout, string(raw))
		return 0
	}
	if err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", agentportal.ServerMessage(err))
		return 1
	}
	PrintAccounts(stdout, *view, pool.AccountID, spec.Product, spec.Prefix)
	if d := pool.Desired(); d != nil {
		fmt.Fprintf(stdout, "Next launch: %s (%s accounts use auto clears it)\n", name(d.AccountID, d.AccountLabel), spec.Prefix)
	}
	return 0
}

func name(id int64, label string) string {
	if label = strings.TrimSpace(label); label == "" {
		return fmt.Sprintf("#%d", id)
	}
	return fmt.Sprintf("#%d %s", id, label)
}

func percentCell(v *float64) string {
	if v == nil {
		return "–"
	}
	return strconv.Itoa(int(*v+0.5)) + " %"
}

// PrintAccounts renders GET /auth/accounts. clx prints the same table.
// Pipes, logs and --minimal get one line per account and per note; a terminal
// narrower than the table gets a stacked record per account and wrapped notes.
func PrintAccounts(w io.Writer, view poolview.View, localBinding int64, product, prefix string) {
	width := 0
	if caps := terminalui.DetectCapsFor(w, ""); caps.IsTTY && caps.Columns > 0 {
		width = caps.Columns
	}
	printAccounts(w, view, localBinding, product, prefix, width)
}

// printAccounts renders the pool for a display width; 0 means unbounded.
func printAccounts(w io.Writer, view poolview.View, localBinding int64, product, prefix string, width int) {
	note := func(text string) {
		if width <= 0 {
			fmt.Fprintln(w, text)
			return
		}
		// The first line uses the full width; continuations hang two spaces in.
		lines := terminalui.WrapText(text, width)
		fmt.Fprintln(w, lines[0])
		if len(lines) > 1 {
			for _, line := range terminalui.WrapText(strings.Join(lines[1:], " "), width-2) {
				fmt.Fprintln(w, "  "+line)
			}
		}
	}
	bound := localBinding
	if view.BoundAccountID != nil {
		bound = *view.BoundAccountID
	}
	if p := view.Policy; p != nil {
		line := fmt.Sprintf("Policy: %s · %s", p.Mode, p.Strategy)
		if p.Strategy == "balanced" {
			line += fmt.Sprintf(" · band %s (%d points)", p.Spread, p.SpreadPoints)
		} else {
			line += fmt.Sprintf(" · ceilings %d/%d %%", p.SoftCeiling, p.HardCeiling)
		}
		line += fmt.Sprintf(" · dwell %d min", p.MinDwellMinutes)
		note(line)
	}
	if len(view.Accounts) == 0 {
		note(fmt.Sprintf("No %s accounts in the pool. Sign in with %s login (first) or %s accounts add (more).", product, prefix, prefix))
		return
	}
	header := []string{"", "ID", "ACCOUNT", "STATE", "VERIFIED", "5H", "7D", "PACE", "PLAN", "SESSIONS"}
	rows := make([][]string, 0, len(view.Accounts))
	for _, a := range view.Accounts {
		marker := ""
		if a.ID == bound {
			marker = "*"
		}
		label := a.Label
		if a.Email != nil && *a.Email != "" && *a.Email != label {
			label += " <" + *a.Email + ">"
		}
		verified := "no"
		if a.Verified {
			verified = "yes"
		}
		plan := "–"
		if a.Plan != nil && *a.Plan != "" {
			plan = *a.Plan
		}
		pace := "–"
		if p := strings.TrimSpace(a.Pace); p != "" {
			pace = p
		}
		rows = append(rows, []string{marker, strconv.FormatInt(a.ID, 10), label, a.State, verified, percentCell(a.ShortUsedPercent), percentCell(a.WeeklyUsedPercent), pace, plan, strconv.Itoa(a.ActiveSessions)})
	}
	if width <= 0 || tableWidth(append([][]string{header}, rows...)) <= width {
		tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
		fmt.Fprintln(tw, strings.Join(header, "\t"))
		for _, row := range rows {
			fmt.Fprintln(tw, strings.Join(row, "\t"))
		}
		_ = tw.Flush()
	} else {
		for _, row := range rows {
			printStackedAccount(w, header, row, width)
		}
	}
	if bound > 0 {
		note(fmt.Sprintf("Bound: #%d", bound))
	}
	if d := view.AccountSwitch; d != nil {
		// A directive is a live switch of the running scope.
		engine := view.Engine
		if engine == "" {
			engine = prefixEngine[prefix]
		}
		note(fmt.Sprintf("Pending switch: → #%d %s (reason: %s), effective %s", d.AccountID, d.AccountLabel, d.Reason, accountpool.LiveSwitchWhen(engine)))
	}
	if r := view.Recommendation; r != nil && strings.TrimSpace(r.Message) != "" {
		note(fmt.Sprintf("Recommendation (%s): %s", r.Action, r.Message))
	}
	if p := view.Pace; p != nil {
		if line := strings.TrimSpace(p.Line); line != "" {
			note(fmt.Sprintf("Pace (%s): %s", p.Verdict, line))
		}
	}
}

// tableWidth is the printed width of rows in the tabwriter layout (two
// spaces between columns, none after the last).
func tableWidth(rows [][]string) int {
	widths := make([]int, len(rows[0]))
	for _, row := range rows {
		for i, cell := range row {
			widths[i] = max(widths[i], terminalui.VisibleWidth(cell))
		}
	}
	total := 0
	for i, w := range widths {
		total += w
		if i < len(widths)-1 {
			total += 2
		}
	}
	return total
}

// printStackedAccount writes one account as a name line and indented
// "column value" pieces packed to width, keeping the table's words.
func printStackedAccount(w io.Writer, header, row []string, width int) {
	marker := row[0]
	if marker == "" {
		marker = " "
	}
	for i, line := range terminalui.WrapText("#"+row[1]+" "+row[2], width-2) {
		if i == 0 {
			fmt.Fprintln(w, marker+" "+line)
		} else {
			fmt.Fprintln(w, "    "+line)
		}
	}
	const indent = "    "
	line := ""
	for i := 3; i < len(row); i++ {
		piece := strings.ToLower(header[i]) + " " + row[i]
		candidate := piece
		if line != "" {
			candidate = line + " · " + piece
		}
		if line != "" && terminalui.VisibleWidth(indent+candidate) > width {
			fmt.Fprintln(w, indent+line)
			candidate = piece
		}
		line = candidate
	}
	if line != "" {
		fmt.Fprintln(w, indent+line)
	}
}

// ParseTarget reads `<id|auto>` (an optional leading #).
func ParseTarget(arg string) (any, error) {
	if arg == "auto" {
		return "auto", nil
	}
	id, err := strconv.ParseInt(strings.TrimPrefix(arg, "#"), 10, 64)
	if err != nil || id <= 0 {
		return nil, errors.New(`target must be an account ID or "auto"`)
	}
	return id, nil
}

func notFound(err error) bool {
	var status interface{ HTTPStatus() int }
	return errors.As(err, &status) && status.HTTPStatus() == http.StatusNotFound
}

func errorCode(err error) string {
	var refusal *agentportal.AccountError
	if errors.As(agentportal.AccountToolError(err), &refusal) {
		return refusal.Code
	}
	return ""
}

// use switches the running sessions of this scope live where the server says
// it can, and otherwise records the account for the engine's next launch.
func use(ctx context.Context, spec Spec, args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprint(stderr, Usage(spec.Prefix, spec.Product))
		return 2
	}
	target, err := ParseTarget(args[0])
	if err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", err.Error())
		return 2
	}
	client, pool, err := spec.Client()
	if err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", err.Error())
		return 1
	}
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	view, _, err := poolview.Fetch(callCtx, client, pool, spec.Engine)
	if err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", agentportal.ServerMessage(err))
		return 1
	}
	if sessions := poolview.Sessions(pool); view.LiveSwitch && len(sessions) > 0 {
		var res *accountpool.SwitchRequestResult
		if spec.EachSession {
			res, err = requestEachSession(callCtx, client, spec.Engine, sessions, target)
		} else {
			for _, session := range sessions {
				res, err = accountpool.RequestSwitch(callCtx, client, spec.Engine, session, target, "host")
				if err == nil || !notFound(err) {
					break
				}
			}
		}
		switch {
		case err == nil:
			if res.AccountSwitch == nil {
				terminalui.Say(stdout, spec.Prefix, terminalui.ToneOK, "accounts", fmt.Sprintf("no switch needed: account #%d stays bound", res.BoundAccountID))
				return 0
			}
			label := res.AccountSwitch.AccountLabel
			if label == "" {
				label = "Account"
			}
			terminalui.Say(stdout, spec.Prefix, terminalui.ToneOK, "accounts", fmt.Sprintf("switch to #%d %s requested; running sessions switch %s", res.AccountSwitch.AccountID, label, accountpool.LiveSwitchWhen(spec.Engine)))
			return 0
		case notFound(err) || errorCode(err) == "account_switch_unsupported_engine":
			// No session of this scope can switch after all: next launch.
		default:
			terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", agentportal.ServerMessage(err))
			return 1
		}
	}
	return NextLaunch(spec, pool, view, target, "running sessions keep their account", stdout, stderr)
}

// NextLaunch records target as the engine's next-launch account (or clears
// the choice for "auto"). after is what the message says about the running
// sessions.
func NextLaunch(spec Spec, pool *accountpool.Context, view *poolview.View, target any, after string, stdout, stderr io.Writer) int {
	if target == "auto" {
		cleared, err := pool.ClearDesired()
		if err != nil {
			terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", "next-launch account: "+err.Error())
			return 1
		}
		message := "the next launch uses the pool policy"
		if cleared {
			message = "next-launch account cleared; the next launch uses the pool policy"
		}
		terminalui.Say(stdout, spec.Prefix, terminalui.ToneOK, "accounts", message)
		return 0
	}
	account, err := agentportal.ChooseNextLaunchAccount(view, spec.Engine, target.(int64))
	if err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", err.Error())
		return 1
	}
	if err := pool.SaveDesired(account.ID, account.Label, "host"); err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", "next-launch account: "+err.Error())
		return 1
	}
	terminalui.Say(stdout, spec.Prefix, terminalui.ToneOK, "accounts", fmt.Sprintf("%s recorded for the next %s launch; %s", name(account.ID, account.Label), spec.Product, after))
	return 0
}

// requestEachSession asks for the switch of every session's scope. The answer
// is the first scope that switches (else the last that answered); a scope
// that cannot switch live is skipped, other errors stop.
func requestEachSession(ctx context.Context, client accountpool.Client, engine string, sessions []string, target any) (*accountpool.SwitchRequestResult, error) {
	var res *accountpool.SwitchRequestResult
	var last error
	for _, session := range sessions {
		r, err := accountpool.RequestSwitch(ctx, client, engine, session, target, "host")
		switch {
		case err == nil:
			if res == nil || res.AccountSwitch == nil {
				res = r
			}
		case notFound(err) || errorCode(err) == "account_switch_unsupported_engine":
			last = err
		default:
			return nil, err
		}
	}
	if res != nil {
		return res, nil
	}
	return nil, last
}

func add(ctx context.Context, spec Spec, args []string, stdout, stderr io.Writer) int {
	for _, arg := range args {
		if arg == "-h" || arg == "--help" {
			fmt.Fprint(stdout, Usage(spec.Prefix, spec.Product))
			return 0
		}
	}
	if !spec.Secure {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", "insecure hosts cannot enroll additional accounts")
		return 1
	}
	if spec.Add == nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", "adding accounts is not supported for "+spec.Product)
		return 1
	}
	res, exit, err := spec.Add(ctx, args, stdout, stderr)
	if err != nil {
		terminalui.Say(stderr, spec.Prefix, terminalui.ToneFail, "accounts", err.Error())
		if exit > 0 {
			return exit
		}
		return 1
	}
	if res.AccountCreated {
		terminalui.Say(stdout, spec.Prefix, terminalui.ToneOK, "accounts", fmt.Sprintf("New account enrolled: #%d %s", res.AccountID, res.AccountLabel))
	} else {
		terminalui.Say(stdout, spec.Prefix, terminalui.ToneOK, "accounts", fmt.Sprintf("Existing account refreshed: #%d %s", res.AccountID, res.AccountLabel))
	}
	return 0
}

// EnrollStaleAfter bounds how long an abandoned plain enrollment directory
// may keep credentials on disk.
const EnrollStaleAfter = time.Hour

// EnrollRoot is the private parent of one engine's enrollment homes,
// ~/.cxx/<engine>-enroll (0700). It lives under the home directory, never
// /tmp (a tmpfs on fleet hosts keeps it in RAM and may be shared). remove
// decides about each leftover entry; nil removes entries older than
// EnrollStaleAfter.
func EnrollRoot(engine string, remove func(path string, info os.FileInfo)) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	root := filepath.Join(home, ".cxx", engine+"-enroll")
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(root, 0o700); err != nil {
		return "", err
	}
	if entries, err := os.ReadDir(root); err == nil {
		for _, entry := range entries {
			info, err := entry.Info()
			if err != nil {
				continue
			}
			path := filepath.Join(root, entry.Name())
			if remove != nil {
				remove(path, info)
			} else if time.Since(info.ModTime()) > EnrollStaleAfter {
				_ = os.RemoveAll(path)
			}
		}
	}
	return root, nil
}

// Enroll uploads an isolated login as a new or refreshed pool account, the
// body clx sends: the server refuses `enroll` combined with a session or an
// account id, so the client must carry no account binding. Acceptance matches
// clx: the server must name the account it stored the login under.
func Enroll(ctx context.Context, client accountpool.Client, engine string, payload json.RawMessage) (*EnrollResult, error) {
	body := map[string]any{"command": "store", "engine": engine, "auth": payload, "enroll": true}
	var out struct {
		Status         string `json:"status"`
		Message        string `json:"message"`
		AccountID      int64  `json:"account_id"`
		AccountLabel   string `json:"account_label"`
		AccountCreated bool   `json:"account_created"`
	}
	if err := client.JSON(ctx, http.MethodPost, "/auth", body, &out, 0); err != nil {
		return nil, err
	}
	if out.Status == "error" {
		return nil, errors.New(out.Message)
	}
	if out.AccountID <= 0 {
		return nil, fmt.Errorf("server did not assign an account (status %q)", out.Status)
	}
	return &EnrollResult{AccountID: out.AccountID, AccountLabel: out.AccountLabel, AccountCreated: out.AccountCreated}, nil
}
