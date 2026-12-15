package cli

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const sceneTextLimit = 512
const sceneAudioLimit = 8 * 1024 * 1024
const sceneCollectPath = "/demo-voice/collect"

var voicePhaseLabels = map[string]string{
	"waiting":    "Waiting for the voice runtime",
	"preparing":  "Preparing the voice and text",
	"generating": "Generating speech",
	"rendering":  "Rendering and checking audio",
	"retrying":   "Retrying the voice sample",
}

func init() {
	register("demo-voice eligibility", cmdDemoVoiceEligibility)
	register("demo-voice narrate", cmdDemoVoiceNarrate)
}

// demoVoiceDeviceApi is authedApi for a direct narration: the box credential is
// dropped, and a host with no device sign-in gets guidance for the flag that
// creates one (a bare `termag login` on a box only checks the box credential).
func demoVoiceDeviceApi(c *Ctx, s *Session) (*Api, error) {
	s.Target.Box = nil
	api, err := authedApi(c, s, 0)
	if err == nil {
		return api, nil
	}
	var cliErr *CliError
	if errors.As(err, &cliErr) && cliErr.Code == "auth_required" {
		return nil, newErr("auth_required", fmt.Sprintf("Not signed in to %s for demo voice; run `termag login --device <name>` at a terminal, or run demo voice on a personally signed-in device", s.Target.Host))
	}
	return nil, err
}

// startMayHaveLanded mirrors demoVoice.ts's: a client timeout, or a connection
// lost after the request was written (ECONNRESET, EOF, EPIPE), can precede a
// response the server never sent. Over HTTP/2 a peer can reset just the stream
// (Go's "stream error: stream ID n; CANCEL; received from peer") without closing
// the connection; CANCEL and INTERNAL_ERROR may follow a processed request, so
// they are ambiguous too. A REFUSED_STREAM reset, by contrast, guarantees the
// peer did not process the request. Everything else that fails to reach the
// orchestrator (DNS, refused or unreachable connections, TLS and connect
// timeouts) and an edge's 502/503/504 (which carry a status) cannot have landed:
// the allowlist, unlike a denylist, does not depend on naming every TLS spelling.
var lostAfterWrite = regexp.MustCompile(`ECONNRESET|EPIPE|EOF|UND_ERR_SOCKET|UND_ERR_CLOSED_RESPONSE|socket hang up|other side closed|broken pipe|aborted|stream error: stream ID [0-9]+; (CANCEL|INTERNAL_ERROR)`)

func startMayHaveLanded(err error) bool {
	var cliErr *CliError
	if !errors.As(err, &cliErr) {
		return false
	}
	if cliErr.Code == "timeout" {
		return true
	}
	return cliErr.Code == "unreachable" && cliErr.Status == 0 && lostAfterWrite.MatchString(cliErr.Message)
}

// A voice command on a box uses its own credential, including in Ask. A
// scoped agent turn must never fall back to a cached personal device login.
func demoVoiceTransport(c *Ctx, args *ParsedArgs) (*Api, string, bool, error) {
	turn := c.Getenv("TERMAG_DEMO_VOICE_CONTEXT")
	if turn == "demo_voice_disabled_for_this_job" {
		return nil, "", false, nil
	}
	session, err := newSession(c, args)
	if err != nil {
		return nil, "", false, err
	}
	if box := boxApi(c, session, 0); box != nil {
		return box, turn, true, nil
	}
	kind := c.Getenv("TERMAG_SESSION_KIND")
	if turn != "" || kind == "chat" || kind == "ask" {
		return nil, "", false, nil
	}
	api, err := demoVoiceDeviceApi(c, session)
	return api, "", false, err
}

type demoVoiceEligibility struct {
	Eligible bool   `json:"eligible"`
	Direct   bool   `json:"direct"`
	Language string `json:"language"`
	Source   string `json:"source"`
}

var demoVoiceLanguageCode = regexp.MustCompile(`^([a-z]{2,3}|qwen-[a-z0-9-]{1,80})$`)

func demoVoiceLanguage(args *ParsedArgs) (string, error) {
	language, provided := args.Str("language")
	if !provided {
		return "", nil
	}
	language = strings.ToLower(strings.TrimSpace(language))
	if !demoVoiceLanguageCode.MatchString(language) {
		return "", newErr("usage", "Use a supported demo voice language code.")
	}
	return language, nil
}

func probeDemoVoice(ctx context.Context, api *Api, turn, language string) (demoVoiceEligibility, error) {
	var result demoVoiceEligibility
	payload := map[string]any{"direct": true}
	if language != "" {
		payload["language"] = language
	}
	if turn != "" {
		payload["context"] = turn
	}
	err := api.Request(ctx, http.MethodPost, "/demo-voice/eligibility", payload, &result)
	if err == nil && language != "" && result.Language != language {
		err = newErr("failed", "This Termag server does not support language-specific demo voices.")
	}
	return result, err
}

func cmdDemoVoiceEligibility(c *Ctx, args *ParsedArgs) (int, error) {
	language, err := demoVoiceLanguage(args)
	if err != nil {
		return 0, err
	}
	api, turn, _, err := demoVoiceTransport(c, args)
	if err != nil {
		return 0, err
	}
	var result demoVoiceEligibility
	if api != nil {
		result, err = probeDemoVoice(context.Background(), api, turn, language)
		if err != nil {
			return 0, err
		}
	}
	if args.JSON {
		output := newObject().Set("eligible", result.Eligible)
		if result.Eligible && result.Direct {
			output.Set("direct", true)
		}
		if language != "" {
			output.Set("language", language)
		}
		if result.Source != "" {
			output.Set("source", result.Source)
		}
		c.Out(JSONText(output))
	} else if result.Eligible && result.Source != "" {
		c.Out(fmt.Sprintf("Demo voice is available for %s using your %s saved voice.", language, result.Source))
	} else if result.Eligible {
		c.Out("Demo voice is available.")
	} else {
		c.Out("Demo voice is unavailable.")
	}
	return 0, nil
}

func cmdDemoVoiceNarrate(c *Ctx, args *ParsedArgs) (int, error) {
	language, err := demoVoiceLanguage(args)
	if err != nil {
		return 0, err
	}
	input, _ := args.Str("text-file")
	output, _ := args.Str("output")
	if input == "" || output == "" {
		return 0, newErr("usage", "Use termag demo-voice narrate --text-file <utf8-script> --output <wav>")
	}
	api, turn, box, err := demoVoiceTransport(c, args)
	if err != nil {
		return 0, err
	}
	if api == nil {
		return 0, newErr("forbidden", "Demo voice is unavailable in this chat turn.")
	}
	text, err := readSceneScript(input)
	if err != nil {
		return 0, err
	}
	var stagingBytes [24]byte
	if _, err := rand.Read(stagingBytes[:]); err != nil {
		return 0, err
	}
	stagingClaim := base64.RawURLEncoding.EncodeToString(stagingBytes[:])
	payload := map[string]any{"text": text, "receipt": true, "stagingClaim": stagingClaim}
	if language != "" {
		payload["language"] = language
	}
	api.MaxResponseBytes = sceneAudioLimit
	interrupted, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	direct := true
	if box && turn != "" {
		payload["context"] = turn
	}
	if language != "" || (box && turn != "" && !args.Bool("direct")) {
		capability, err := probeDemoVoice(interrupted, api, turn, language)
		if err != nil {
			return 0, err
		}
		direct = !box || turn == "" || args.Bool("direct") || (capability.Eligible && capability.Direct)
	}
	if direct {
		payload["direct"] = true
	}
	var request struct {
		ApprovalURL string `json:"approvalUrl"`
		Claim       string `json:"claim"`
		Direct      bool   `json:"direct"`
	}
	pendingClaim := stagingClaim
	defer func() {
		if pendingClaim == "" {
			return
		}
		cleanup, release := context.WithTimeout(context.Background(), 2*time.Second)
		defer release()
		_ = api.Request(cleanup, http.MethodPost, "/demo-voice/cancel", map[string]string{"claim": pendingClaim}, nil)
	}()
	start := func() error {
		return api.Request(interrupted, http.MethodPost, "/demo-voice/requests", payload, &request)
	}
	startErr := start()
	if direct && interrupted.Err() == nil && startMayHaveLanded(startErr) {
		// A lost response may follow a successful start. Collect the original claim.
		request.Claim = stagingClaim
		request.Direct = true
		startErr = nil
	}
	if interrupted.Err() != nil {
		return 0, newErr("failed", "Demo voice request cancelled.")
	}
	if startErr != nil {
		return 0, startErr
	}
	if request.Claim == "" {
		return 0, newErr("failed", "Termag returned an invalid demo voice claim")
	}
	pendingClaim = request.Claim
	if direct {
		if !request.Direct {
			return 0, newErr("failed", "This Termag server needs an update for direct demo voice. Use a matching older CLI for browser approval.")
		}
	} else {
		approval, err := url.ParseRequestURI(request.ApprovalURL)
		if err != nil || approval.Hostname() == "" || approval.User != nil || (approval.Scheme != "https" && approval.Scheme != "http") {
			return 0, newErr("failed", "Termag returned an invalid demo voice approval request")
		}
		c.Err("Approve this script in your signed-in Termag browser: " + approval.String())
	}

	ctx := interrupted
	interval := c.PollInterval
	if interval <= 0 {
		interval = 2 * time.Second
	}
	poll := time.NewTicker(interval)
	defer poll.Stop()
	lastPhase, lastElapsed := "", -15
	failures := 0
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			continue
		case <-poll.C:
		}
		response, err := api.requestResponse(ctx, http.MethodPost, sceneCollectPath, map[string]string{"claim": request.Claim})
		if err == nil && response.status != http.StatusOK && response.status != http.StatusAccepted {
			_, err = api.decode(response)
			if err == nil {
				err = newErr("failed", "Termag returned an unexpected demo voice response")
			}
		}
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			var cliErr *CliError
			if errors.As(err, &cliErr) && (cliErr.Code == "timeout" || cliErr.Code == "unreachable") {
				failures++
				if failures < 3 {
					continue
				}
			}
			return 0, err
		}
		if response.status == http.StatusAccepted {
			failures = 0
			phase := response.headers.Get("X-Termag-Voice-Phase")
			elapsed, err := strconv.Atoi(response.headers.Get("X-Termag-Voice-Elapsed"))
			valid := err == nil && elapsed >= 0
			if label := voicePhaseLabels[phase]; label != "" && (phase != lastPhase || (valid && elapsed-lastElapsed >= 15)) {
				if valid {
					label += " (" + strconv.Itoa(elapsed) + "s elapsed)"
					lastElapsed = elapsed
				}
				c.Err(label + ".")
				lastPhase = phase
			}
			continue
		}
		media, _, _ := mime.ParseMediaType(response.headers.Get("Content-Type"))
		wav := response.text
		if media != "audio/wav" || len(wav) < 44 || string(wav[:4]) != "RIFF" || string(wav[8:12]) != "WAVE" || binary.LittleEndian.Uint32(wav[4:8]) != uint32(len(wav)-8) {
			return 0, newErr("failed", "Termag returned an invalid demo voice WAV")
		}
		if err := writeSceneAudio(output, wav); err != nil {
			return 0, err
		}
		// An unconfirmed collection is still removed at the server's deadline.
		ack, cancelAck := context.WithTimeout(context.Background(), 5*time.Second)
		if api.Request(ack, http.MethodPost, sceneCollectPath, map[string]any{"claim": request.Claim, "received": true}, nil) == nil {
			pendingClaim = ""
		}
		cancelAck()
		if args.JSON {
			c.Out(JSONText(newObject().Set("output", output)))
		} else {
			c.Out(output)
		}
		return ExitOK, nil
	}
	if interrupted.Err() != nil {
		return 0, newErr("failed", "Demo voice request cancelled.")
	}
	return 0, newErr("failed", "Demo voice request expired. Run the command again.")
}

func readSceneScript(path string) (string, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", newErr("usage", "Could not open the demo voice script")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return "", newErr("usage", "The demo voice script must be a readable regular file")
	}
	data, err := io.ReadAll(io.LimitReader(file, sceneTextLimit+1))
	if err != nil || len(data) > sceneTextLimit || !utf8.Valid(data) || strings.TrimSpace(string(data)) == "" {
		return "", newErr("usage", "The demo voice script must be nonempty UTF-8 and at most 512 bytes")
	}
	return string(data), nil
}

func writeSceneAudio(output string, wav []byte) error {
	file, err := os.CreateTemp(filepath.Dir(output), ".termag-voice-*.wav")
	if err != nil {
		return newErr("failed", "Could not create a temporary demo voice WAV beside the output")
	}
	defer os.Remove(file.Name())
	_, err = file.Write(wav)
	closeErr := file.Close()
	if err != nil || closeErr != nil || os.Rename(file.Name(), output) != nil {
		return newErr("failed", "Could not save the demo voice WAV")
	}
	return nil
}
