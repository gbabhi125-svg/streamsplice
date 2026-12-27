// Package config loads and validates the gateway's JSON config file.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"
)

type Config struct {
	Listen string `json:"listen"`

	// GatewayKeysEnv names an environment variable holding a comma separated
	// list of keys that callers must present. Empty means the gateway is open.
	GatewayKeysEnv string `json:"gateway_keys_env"`

	// AdminKeyEnv names an environment variable holding the key for /metrics
	// and for the details in /healthz. Empty means both are open.
	AdminKeyEnv string `json:"admin_key_env"`

	// MaxInFlight is how many requests may run at once. More are refused with a
	// 503, which is kinder to callers than slowing everyone down.
	MaxInFlight int `json:"max_in_flight"`

	// TrustProxy makes the gateway read the caller's address from
	// X-Forwarded-For. Only turn it on behind a proxy that sets that header.
	TrustProxy bool `json:"trust_proxy"`

	RateLimit RateLimit           `json:"rate_limit"`
	Breaker   Breaker             `json:"breaker"`
	Timeouts  Timeouts            `json:"timeouts"`
	Providers map[string]Provider `json:"providers"`
	Routes    map[string][]Target `json:"routes"`
}

type RateLimit struct {
	PerMinute float64 `json:"per_minute"`
	Burst     int     `json:"burst"`
}

type Breaker struct {
	Failures int      `json:"failures"`
	Cooldown Duration `json:"cooldown"`
}

type Timeouts struct {
	FirstToken Duration `json:"first_token"` // streaming: wait for the first token
	Idle       Duration `json:"idle"`        // streaming: longest gap between tokens
	Attempt    Duration `json:"attempt"`     // not streaming: one target's whole answer
	Total      Duration `json:"total"`       // the whole request, every target included
}

type Provider struct {
	BaseURL string `json:"base_url"`
	KeyEnv  string `json:"key_env"`
}

type Target struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

// ID identifies a target in logs, metrics and the breaker table.
func (t Target) ID() string { return t.Provider + "/" + t.Model }

// Duration reads "10s" style strings from JSON.
type Duration time.Duration

func (d *Duration) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("duration must be a string such as \"10s\": %w", err)
	}
	v, err := time.ParseDuration(s)
	if err != nil {
		return err
	}
	*d = Duration(v)
	return nil
}

func (d Duration) D() time.Duration { return time.Duration(d) }

func Load(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var c Config
	if err := dec.Decode(&c); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	c.ApplyDefaults()
	return &c, c.Validate()
}

func (c *Config) ApplyDefaults() {
	if c.Listen == "" {
		c.Listen = "127.0.0.1:8080"
	}
	if c.MaxInFlight == 0 {
		c.MaxInFlight = 512
	}
	if c.RateLimit.PerMinute == 0 {
		c.RateLimit.PerMinute = 60
	}
	if c.RateLimit.Burst == 0 {
		c.RateLimit.Burst = 10
	}
	if c.Breaker.Failures == 0 {
		c.Breaker.Failures = 3
	}
	def := func(d *Duration, v time.Duration) {
		if *d == 0 {
			*d = Duration(v)
		}
	}
	def(&c.Breaker.Cooldown, 20*time.Second)
	def(&c.Timeouts.FirstToken, 15*time.Second)
	def(&c.Timeouts.Idle, 10*time.Second)
	def(&c.Timeouts.Attempt, 60*time.Second)
	def(&c.Timeouts.Total, 5*time.Minute)
}

func (c *Config) Validate() error {
	var errs []error
	if c.MaxInFlight < 0 || c.RateLimit.PerMinute < 0 || c.RateLimit.Burst < 0 || c.Breaker.Failures < 0 {
		errs = append(errs, errors.New("max_in_flight, rate_limit and breaker values must be positive"))
	}
	for name, p := range c.Providers {
		u, err := url.Parse(p.BaseURL)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			errs = append(errs, fmt.Errorf("provider %q: base_url must be an http or https URL", name))
		}
	}
	if len(c.Routes) == 0 {
		errs = append(errs, errors.New("at least one route is required"))
	}
	for route, targets := range c.Routes {
		if len(targets) == 0 {
			errs = append(errs, fmt.Errorf("route %q has no targets", route))
		}
		for _, t := range targets {
			if _, ok := c.Providers[t.Provider]; !ok {
				errs = append(errs, fmt.Errorf("route %q uses unknown provider %q", route, t.Provider))
			}
			if t.Model == "" {
				errs = append(errs, fmt.Errorf("route %q has a target without a model", route))
			}
		}
	}
	return errors.Join(errs...)
}

// GatewayKeys returns the caller keys from the environment, if any are set.
func (c *Config) GatewayKeys() []string {
	if c.GatewayKeysEnv == "" {
		return nil
	}
	var keys []string
	for _, k := range strings.Split(os.Getenv(c.GatewayKeysEnv), ",") {
		if k = strings.TrimSpace(k); k != "" {
			keys = append(keys, k)
		}
	}
	return keys
}
