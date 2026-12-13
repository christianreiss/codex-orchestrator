package main

import "testing"

// The engine doctor hint when no persona command is on PATH.
func TestEngineDoctorHintGolden(t *testing.T) {
	assertGolden(t, "doctor_hint.golden", engineDoctorHint(nil)+"\n")
}
