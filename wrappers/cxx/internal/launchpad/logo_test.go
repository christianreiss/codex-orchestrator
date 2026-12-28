package launchpad

import "testing"

// The mark is the compass's centre. It covers no word at any size, and it has
// no ground of its own: where it leaves a pixel free, the clouds' light shows.
func TestIrisIsTheCentreOfTheCompass(t *testing.T) {
	for _, n := range []int{2, 3, 4} {
		for _, size := range [][2]int{{80, 24}, {100, 30}, {132, 40}} {
			p, _ := nebulaPicker(t, allEngines()[:n], size[0], size[1])
			fr := p.composeNebula()
			if len(fr.cv.marks) < 40 {
				t.Fatalf("%d engines %v: %d cells of the mark are drawn", n, size, len(fr.cv.marks))
			}
			for i := range fr.cv.marks {
				if cell := fr.cv.buf.CellAt(i%fr.cv.w, i/fr.cv.w); cell != nil && cell.Content != " " && cell.Content != "" {
					t.Fatalf("%d engines %v: the mark covers %q", n, size, cell.Content)
				}
			}
			p.paintSky(fr.cv, fr.f, fr.pills, fr.t, fr.hubOff)
			for i, m := range fr.cv.marks {
				if m.bottom.A > 0 {
					continue
				}
				x, y := i%fr.cv.w, i/fr.cv.w
				light, _ := fr.f.atF(float64(x)+0.5, float64(y)+0.75)
				if got := rgbOf(fr.cv.buf.CellAt(x, y).Style.Bg); got != rgbOf(light.RGBA()) {
					t.Fatalf("%d engines %v: the free half of cell %d,%d is %v, the light there %v", n, size, x, y, got, light)
				}
			}
		}
	}
}

// One engine's centre holds words, so the mark stands above the title, on a
// screen with the rows to spare and nowhere else.
func TestIrisStandsAboveTheTitleWithOneEngine(t *testing.T) {
	for _, tc := range []struct {
		h    int
		want bool
	}{{24, false}, {34, false}, {35, true}, {48, true}} {
		p, _ := nebulaPicker(t, []Engine{claudeFleet()}, 120, tc.h)
		if !p.nebulaCross() {
			t.Fatal("the fixture has no model clouds")
		}
		st := p.stageGeometry()
		if got := st.logo >= 0; got != tc.want {
			t.Fatalf("height %d: mark %v, want %v", tc.h, got, tc.want)
		}
		if tc.want && (st.title != st.logo+logoRows || st.foot+footerRows > tc.h) {
			t.Fatalf("height %d: mark %d, title %d, footer %d", tc.h, st.logo, st.title, st.foot)
		}
		if got := len(p.composeNebula().cv.marks) > 0; got != tc.want {
			t.Fatalf("height %d: mark drawn %v, want %v", tc.h, got, tc.want)
		}
	}
}
