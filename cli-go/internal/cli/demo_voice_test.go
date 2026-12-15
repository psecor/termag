package cli

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDemoVoiceDeniedChat(t *testing.T) {
	c, stdout, stderr := testCtx(t)
	c.Env["TERMAG_DEMO_VOICE_CONTEXT"] = "demo_voice_disabled_for_this_job"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("denied chat made an HTTP request")
	}))
	defer server.Close()
	output := filepath.Join(c.Home, "scene.wav")
	if err := os.WriteFile(output, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	code := Run([]string{"demo-voice", "narrate", "--host", server.URL + "/termag", "--text-file", filepath.Join(c.Home, "absent.txt"), "--output", output}, c)
	data, err := os.ReadFile(output)
	if code == 0 || stdout.Len() != 0 || !strings.Contains(stderr.String(), "Demo voice is unavailable in this chat turn") || err != nil || string(data) != "original" {
		t.Fatalf("denied chat touched the output or emitted the wrong error: exit %d, %s", code, stderr.String())
	}
}

func TestDemoVoiceNarrate(t *testing.T) {
	for _, mode := range []string{"ready", "language", "lost_staging", "older_server", "interrupted", "revoked", "not_enrolled", "timed_out", "invalid_audio", "signed_out"} {
		t.Run(mode, func(t *testing.T) {
			c, stdout, stderr := testCtx(t)
			c.PollInterval = time.Millisecond
			var polls atomic.Int32
			var acknowledgments, cancels, starts atomic.Int32
			var staged atomic.Value
			scene := "A fixture script.\n"
			if mode == "language" {
				scene = "設定を開いて、変更を確認します。\n"
			}
			output := filepath.Join(c.Home, "scene.wav")
			wav := make([]byte, 44)
			copy(wav, "RIFF")
			binary.LittleEndian.PutUint32(wav[4:8], uint32(len(wav)-8))
			copy(wav[8:], "WAVE")
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer fixture-access" {
					t.Errorf("unexpected method or missing authorization on %s", r.URL.Path)
				}
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Errorf("unexpected payload shape on %s", r.URL.Path)
				}
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/termag/api/cli/v1/demo-voice/eligibility":
					if mode != "language" || body["language"] != "ja" {
						t.Error("expected explicit Japanese capability check")
					}
					_, _ = w.Write([]byte(`{"eligible":true,"direct":true,"language":"ja","source":"es"}`))
				case "/termag/api/cli/v1/demo-voice/requests":
					if mode == "language" && body["language"] != "ja" {
						t.Error("expected explicit Japanese staging")
					}
					starts.Add(1)
					if body["text"] != scene || body["receipt"] != true || body["direct"] != true {
						t.Error("script not preserved")
					}
					claim, _ := body["stagingClaim"].(string)
					if raw, err := base64.RawURLEncoding.DecodeString(claim); err != nil || len(raw) != 24 {
						t.Error("invalid staging claim")
					}
					staged.Store(claim)
					if mode == "lost_staging" {
						conn, _, err := w.(http.Hijacker).Hijack()
						if err != nil {
							t.Error(err)
							return
						}
						_ = conn.Close()
						return
					}
					w.WriteHeader(202)
					if mode == "older_server" {
						_, _ = w.Write([]byte(`{"approvalUrl":"https://termag.example/approve","claim":"fixture"}`))
						return
					}
					_, _ = w.Write([]byte(`{"direct":true,"claim":"fixture"}`))
				case "/termag/api/cli/v1/demo-voice/cancel":
					wantClaim := any("fixture")
					if mode == "lost_staging" {
						wantClaim = staged.Load()
					}
					if body["claim"] != wantClaim {
						t.Error("missing cancellation claim")
					}
					cancels.Add(1)
					w.WriteHeader(204)
				case "/termag/api/cli/v1/demo-voice/collect":
					wantClaim := any("fixture")
					if mode == "lost_staging" {
						wantClaim = staged.Load()
					}
					if body["claim"] != wantClaim {
						t.Error("missing request claim")
					}
					if body["received"] == true {
						acknowledgments.Add(1)
						data, err := os.ReadFile(output)
						if err != nil || !bytes.Equal(data, wav) {
							t.Error("acknowledged before the WAV was saved")
						}
						w.WriteHeader(204)
						return
					}
					poll := polls.Add(1)
					if poll <= 2 {
						w.Header().Set("X-Termag-Voice-Phase", "generating")
						w.Header().Set("X-Termag-Voice-Elapsed", "19")
						w.WriteHeader(202)
						return
					}
					if mode == "revoked" {
						w.WriteHeader(403)
						_, _ = w.Write([]byte(`{"error":"Demo voice is unavailable for this account.","code":"demo_voice_disabled"}`))
						return
					}
					if mode == "not_enrolled" {
						w.WriteHeader(404)
						_, _ = w.Write([]byte(`{"error":"Enroll your demo voice in Termag Settings first.","code":"not_enrolled"}`))
						return
					}
					if mode == "timed_out" {
						w.WriteHeader(504)
						_, _ = w.Write([]byte(`{"error":"Demo voice took too long.","code":"timed_out"}`))
						return
					}
					w.Header().Set("Content-Type", "audio/wav")
					if mode == "interrupted" && poll == 3 {
						w.Header().Set("Content-Length", strconv.Itoa(len(wav)))
						_, _ = w.Write(wav[:12])
						return
					}
					if mode == "invalid_audio" {
						_, _ = w.Write([]byte("bad wav"))
						return
					}
					_, _ = w.Write(wav)
				default:
					t.Errorf("unexpected path %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			if mode != "signed_out" {
				login := newStoredLogin("tmcli_device-fixture", "fixture-access", time.Now().Add(time.Hour).Format(time.RFC3339), "fixture", "fixture@example.test", "fixture", "", "")
				if err := SaveLogin(CredentialsPath(c.Env, c.Home), server.URL+"/termag", login); err != nil {
					t.Fatal(err)
				}
			}
			script := filepath.Join(c.Home, "script.txt")
			if err := os.WriteFile(script, []byte(scene), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(output, []byte("original"), 0644); err != nil {
				t.Fatal(err)
			}
			args := []string{"demo-voice", "narrate", "--host", server.URL + "/termag", "--text-file", script, "--output", output}
			if mode == "language" {
				args = append(args, "--language", " JA ")
			}
			code := Run(args, c)
			data, err := os.ReadFile(output)
			if err != nil {
				t.Fatal(err)
			}
			if mode == "ready" || mode == "language" || mode == "interrupted" || mode == "lost_staging" {
				wantPolls := int32(3)
				if mode == "interrupted" {
					wantPolls++
				}
				info, err := os.Stat(output)
				if err != nil || info.Mode().Perm() != 0600 || code != 0 || !bytes.Equal(data, wav) || !strings.Contains(stdout.String(), output) || strings.Contains(stderr.String(), "Approve this script") || starts.Load() != 1 || polls.Load() != wantPolls || acknowledgments.Load() != 1 || strings.Count(stderr.String(), "Generating speech (19s elapsed).") != 1 {
					t.Fatalf("narration failed (exit %d): %s", code, stderr.String())
				}
				return
			}
			wantCode := map[string]int{"older_server": ExitFailed, "revoked": ExitFailed, "not_enrolled": 3, "timed_out": 1, "invalid_audio": 1, "signed_out": 4}[mode]
			if mode == "older_server" && (!strings.Contains(stderr.String(), "server needs an update") || polls.Load() != 0) {
				t.Fatalf("older server should produce upgrade guidance before polling: %s", stderr.String())
			}
			if mode == "revoked" && (!strings.Contains(stderr.String(), "Demo voice is unavailable for this account.") || polls.Load() != 3) {
				t.Fatalf("revocation must stop polling and explain the denial: %s", stderr.String())
			}
			if mode != "signed_out" && cancels.Load() != 1 {
				t.Fatal("abandoned claim was not cancelled")
			}
			if code != wantCode || string(data) != "original" || stdout.Len() > 0 || acknowledgments.Load() != 0 {
				t.Fatalf("failure exit %d, want %d with output preserved: %s", code, wantCode, stderr.String())
			}
		})
	}
}

func TestDemoVoiceEligibilityUsesBoxInShellChatAndAsk(t *testing.T) {
	c, stdout, stderr := testCtx(t)
	var actorContext string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/termag/api/cli/v1/demo-voice/eligibility" {
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
		var body struct {
			Context string
			Direct  bool
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if r.Header.Get("Authorization") != "Bearer tmag_fixture_box" || body.Context != actorContext || !body.Direct {
			t.Error("wrong principal or context")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"eligible":true,"direct":true}`))
	}))
	defer server.Close()
	host := server.URL + "/termag"
	config := filepath.Join(c.Home, "agent.config.json")
	if err := os.WriteFile(config, []byte(`{"termag_url":"`+host+`/ws/agent","token":"tmag_fixture_box"}`), 0600); err != nil {
		t.Fatal(err)
	}
	c.Env["TERMAG_AGENT_CONFIG"] = config
	login := newStoredLogin("tmcli_device-fixture", "fixture-access", time.Now().Add(time.Hour).Format(time.RFC3339), "fixture", "fixture@example.test", "fixture", "", "")
	if err := SaveLogin(CredentialsPath(c.Env, c.Home), host, login); err != nil {
		t.Fatal(err)
	}
	args := []string{"demo-voice", "eligibility", "--host", host, "--json"}
	for _, kind := range []string{"", "chat", "ask"} {
		stdout.Reset()
		actorContext = ""
		if kind == "chat" {
			actorContext = strings.Repeat("a", 32)
		}
		c.Env["TERMAG_SESSION_KIND"] = kind
		c.Env["TERMAG_DEMO_VOICE_CONTEXT"] = actorContext
		if code := Run(args, c); code != 0 || !strings.Contains(stdout.String(), `"direct": true`) {
			t.Fatalf("%s eligibility failed: %d %s", kind, code, stderr.String())
		}
	}
}

func TestDemoVoiceDirectOnlyDoesNotOfferApproval(t *testing.T) {
	c, _, stderr := testCtx(t)
	turn := strings.Repeat("a", 32)
	var started atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tmag_fixture_box" {
			t.Error("expected box principal")
		}
		switch filepath.Base(r.URL.Path) {
		case "requests":
			started.Add(1)
			var body struct {
				Context string
				Direct  bool
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !body.Direct || body.Context != turn {
				t.Errorf("expected direct start with the legacy selector, got %+v (%v)", body, err)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(403)
			_, _ = w.Write([]byte(`{"error":"Box is now shared.","code":"forbidden"}`))
		case "cancel":
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected request: %s", r.URL.Path)
		}
	}))
	defer server.Close()
	host := server.URL + "/termag"
	config := filepath.Join(c.Home, "agent.config.json")
	script := filepath.Join(c.Home, "scene.txt")
	if err := os.WriteFile(config, []byte(`{"termag_url":"`+host+`/ws/agent","token":"tmag_fixture_box"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(script, []byte("A fixture scene."), 0600); err != nil {
		t.Fatal(err)
	}
	c.Env["TERMAG_AGENT_CONFIG"] = config
	c.Env["TERMAG_SESSION_KIND"] = "chat"
	c.Env["TERMAG_DEMO_VOICE_CONTEXT"] = turn
	code := Run([]string{"demo-voice", "narrate", "--host", host, "--direct", "--text-file", script, "--output", filepath.Join(c.Home, "scene.wav")}, c)
	if code == 0 || started.Load() != 1 || strings.Contains(stderr.String(), "Approve this script") {
		t.Fatalf("direct-only command did not fail without approval: %d %s", code, stderr.String())
	}
}

func TestStartMayHaveLanded(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"timeout", newErr("timeout", "Timed out waiting for the orchestrator"), true},
		{"connection reset", newErr("unreachable", "Can't reach the orchestrator at x (ECONNRESET)"), true},
		{"early eof", newErr("unreachable", "Can't reach the orchestrator at x (EOF)"), true},
		{"broken pipe", newErr("unreachable", "Can't reach the orchestrator at x (broken pipe)"), true},
		{"http2 stream cancel", newErr("unreachable", "Can't reach the orchestrator at x (stream error: stream ID 1; CANCEL; received from peer)"), true},
		{"http2 stream internal error", newErr("unreachable", "Can't reach the orchestrator at x (stream error: stream ID 3; INTERNAL_ERROR; received from peer)"), true},
		{"http2 stream refused", newErr("unreachable", "Can't reach the orchestrator at x (stream error: stream ID 1; REFUSED_STREAM; received from peer)"), false},
		{"dns", newErr("unreachable", "Can't reach the orchestrator at x (ENOTFOUND)"), false},
		{"connection refused", newErr("unreachable", "Can't reach the orchestrator at x (ECONNREFUSED)"), false},
		{"self-signed certificate", newErr("unreachable", "Can't reach the orchestrator at x (DEPTH_ZERO_SELF_SIGNED_CERT)"), false},
		{"untrusted chain", newErr("unreachable", "Can't reach the orchestrator at x (UNABLE_TO_VERIFY_LEAF_SIGNATURE)"), false},
		{"tls handshake timeout", newErr("unreachable", "Can't reach the orchestrator at x (tls: handshake timeout)"), false},
		{"edge 503", &CliError{Code: "unreachable", Status: 503, Message: "x is not answering right now (HTTP 503)"}, false},
		{"other error", newErr("failed", "nope"), false},
		{"no error", nil, false},
	}
	for _, tc := range cases {
		if got := startMayHaveLanded(tc.err); got != tc.want {
			t.Errorf("%s: startMayHaveLanded = %v, want %v", tc.name, got, tc.want)
		}
	}
}
