package agentbus

import (
	"encoding/json"
	"strings"
)

func stringArg(values map[string]any, key string) string {
	value, _ := values[key].(string)
	return strings.TrimSpace(value)
}

func boolArg(values map[string]any, key string) bool {
	value, _ := values[key].(bool)
	return value
}

func intArg(values map[string]any, key string, fallback int) int {
	switch value := values[key].(type) {
	case float64:
		return int(value)
	case json.Number:
		parsed, _ := value.Int64()
		return int(parsed)
	case int:
		return value
	default:
		return fallback
	}
}

func copyOptional(source, target map[string]any, keys ...string) {
	for _, key := range keys {
		if value, ok := source[key]; ok && value != nil {
			target[key] = value
		}
	}
}
