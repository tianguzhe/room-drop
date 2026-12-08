package main

import (
	"fmt"
	"strings"
)

// Pure-Go QR Code SVG generator (ISO/IEC 18004, Byte mode, Error Correction Level L, Versions 1-10).
// Supports UTF-8 payloads up to 271 bytes with zero external dependencies.

type qrBlockSpec struct {
	count     int
	dataBytes int
	ecBytes   int
}

type qrVersionSpec struct {
	version     int
	size        int
	totalData   int
	blocks      []qrBlockSpec
	alignCoords []int
}

var qrVersions = []qrVersionSpec{
	{version: 1, size: 21, totalData: 19, blocks: []qrBlockSpec{{1, 19, 7}}, alignCoords: nil},
	{version: 2, size: 25, totalData: 34, blocks: []qrBlockSpec{{1, 34, 10}}, alignCoords: []int{6, 18}},
	{version: 3, size: 29, totalData: 55, blocks: []qrBlockSpec{{1, 55, 15}}, alignCoords: []int{6, 22}},
	{version: 4, size: 33, totalData: 80, blocks: []qrBlockSpec{{1, 80, 20}}, alignCoords: []int{6, 26}},
	{version: 5, size: 37, totalData: 108, blocks: []qrBlockSpec{{1, 108, 26}}, alignCoords: []int{6, 30}},
	{version: 6, size: 41, totalData: 136, blocks: []qrBlockSpec{{2, 68, 18}}, alignCoords: []int{6, 34}},
	{version: 7, size: 45, totalData: 156, blocks: []qrBlockSpec{{2, 78, 20}}, alignCoords: []int{6, 22, 38}},
	{version: 8, size: 49, totalData: 194, blocks: []qrBlockSpec{{2, 97, 24}}, alignCoords: []int{6, 24, 42}},
	{version: 9, size: 53, totalData: 232, blocks: []qrBlockSpec{{2, 116, 30}}, alignCoords: []int{6, 26, 46}},
	{version: 10, size: 57, totalData: 274, blocks: []qrBlockSpec{{2, 68, 18}, {2, 69, 18}}, alignCoords: []int{6, 28, 50}},
}

func generateQRSVG(text string) (string, error) {
	payload := []byte(text)
	var spec *qrVersionSpec
	for i := range qrVersions {
		v := &qrVersions[i]
		// Byte mode overhead: 4 bits mode + (8 or 16) bits length -> 2 or 3 bytes
		overhead := 2
		if v.version >= 10 {
			overhead = 3
		}
		if len(payload) <= v.totalData-overhead {
			spec = v
			break
		}
	}
	if spec == nil {
		return "", fmt.Errorf("text too long for QR code (%d bytes, max 271)", len(payload))
	}

	dataCW := encodeQRDataBytesForVersion(payload, spec.totalData, spec.version)
	allCW := interleaveBlocks(dataCW, spec.blocks)

	// Build base matrix with function patterns
	n := spec.size
	baseMod := make([][]bool, n)
	isFunc := make([][]bool, n)
	for y := 0; y < n; y++ {
		baseMod[y] = make([]bool, n)
		isFunc[y] = make([]bool, n)
	}
	drawFunctionPatterns(baseMod, isFunc, spec)
	drawDataBits(baseMod, isFunc, allCW)

	// Try all 8 masks and pick lowest penalty score
	bestPenalty := int(^uint(0) >> 1)
	var bestGrid [][]bool
	for mask := 0; mask < 8; mask++ {
		grid := cloneGrid(baseMod)
		applyMask(grid, isFunc, mask)
		drawFormatBits(grid, mask)
		if spec.version >= 7 {
			drawVersionBits(grid, spec.version)
		}
		p := evaluatePenalty(grid)
		if p < bestPenalty {
			bestPenalty = p
			bestGrid = grid
		}
	}

	const quiet = 4
	total := n + quiet*2
	var b strings.Builder
	b.Grow(8192)
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" shape-rendering="crispEdges">`, total, total)
	b.WriteString(`<rect width="100%" height="100%" fill="#ffffff"/>`)
	b.WriteString(`<path fill="#111827" d="`)
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if bestGrid[y][x] {
				fmt.Fprintf(&b, "M%d,%dh1v1h-1z", x+quiet, y+quiet)
			}
		}
	}
	b.WriteString(`"/></svg>`)
	return b.String(), nil
}

func encodeQRDataBytes(payload []byte, dataBytes int) []byte {
	return encodeQRDataBytesForVersion(payload, dataBytes, 1)
}

func encodeQRDataBytesForVersion(payload []byte, dataBytes, version int) []byte {
	var bits []byte
	appendBits := func(val uint, count int) {
		for i := count - 1; i >= 0; i-- {
			bits = append(bits, byte((val>>uint(i))&1))
		}
	}

	// Mode indicator: Byte mode (0100)
	appendBits(0b0100, 4)
	// Character count indicator: 8 bits for Versions 1-9, 16 bits for Versions 10-26
	countBits := 8
	if version >= 10 {
		countBits = 16
	}
	appendBits(uint(len(payload)), countBits)
	for _, c := range payload {
		appendBits(uint(c), 8)
	}

	capacityBits := dataBytes * 8
	// Terminator (up to 4 zero bits)
	term := capacityBits - len(bits)
	if term > 4 {
		term = 4
	}
	appendBits(0, term)

	// Pad to byte boundary
	for len(bits)%8 != 0 {
		bits = append(bits, 0)
	}

	// Pack bits into bytes
	out := make([]byte, 0, dataBytes)
	for i := 0; i < len(bits); i += 8 {
		var v byte
		for j := 0; j < 8; j++ {
			v = (v << 1) | bits[i+j]
		}
		out = append(out, v)
	}

	// Pad codewords alternating 0xEC, 0x11
	pad := []byte{0xEC, 0x11}
	for idx := 0; len(out) < dataBytes; idx++ {
		out = append(out, pad[idx%2])
	}
	return out
}

func interleaveBlocks(dataCW []byte, blockSpecs []qrBlockSpec) []byte {
	var dataBlocks [][]byte
	var ecBlocks [][]byte
	offset := 0
	maxDataLen := 0
	maxECLen := 0

	for _, bs := range blockSpecs {
		for i := 0; i < bs.count; i++ {
			db := dataCW[offset : offset+bs.dataBytes]
			offset += bs.dataBytes
			eb := reedSolomonEC(db, bs.ecBytes)
			dataBlocks = append(dataBlocks, db)
			ecBlocks = append(ecBlocks, eb)
			if len(db) > maxDataLen {
				maxDataLen = len(db)
			}
			if len(eb) > maxECLen {
				maxECLen = len(eb)
			}
		}
	}

	out := make([]byte, 0, len(dataCW)+len(ecBlocks)*maxECLen)
	for i := 0; i < maxDataLen; i++ {
		for _, db := range dataBlocks {
			if i < len(db) {
				out = append(out, db[i])
			}
		}
	}
	for i := 0; i < maxECLen; i++ {
		for _, eb := range ecBlocks {
			if i < len(eb) {
				out = append(out, eb[i])
			}
		}
	}
	return out
}

func gfMul(a, b byte) byte {
	var res byte
	for i := 0; i < 8; i++ {
		if (b & 1) != 0 {
			res ^= a
		}
		hi := (a & 0x80) != 0
		a <<= 1
		if hi {
			a ^= 0x1D // primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
		}
		b >>= 1
	}
	return res
}

func reedSolomonEC(data []byte, ecLen int) []byte {
	gen := make([]byte, ecLen+1)
	gen[0] = 1
	var root byte = 1
	for i := 0; i < ecLen; i++ {
		for j := i + 1; j >= 1; j-- {
			gen[j] ^= gfMul(gen[j-1], root)
		}
		root = gfMul(root, 2)
	}

	rem := make([]byte, ecLen)
	for _, b := range data {
		factor := b ^ rem[0]
		copy(rem, rem[1:])
		rem[ecLen-1] = 0
		for j := 0; j < ecLen; j++ {
			rem[j] ^= gfMul(gen[j+1], factor)
		}
	}
	return rem
}

func drawFunctionPatterns(mod, isFunc [][]bool, spec *qrVersionSpec) {
	n := spec.size
	setFunc := func(x, y int, dark bool) {
		if x >= 0 && x < n && y >= 0 && y < n {
			mod[y][x] = dark
			isFunc[y][x] = true
		}
	}

	// Timing patterns
	for i := 0; i < n; i++ {
		setFunc(6, i, i%2 == 0)
		setFunc(i, 6, i%2 == 0)
	}

	// Finder patterns + separators (top-left, top-right, bottom-left)
	drawFinder := func(cx, cy int) {
		for dy := -4; dy <= 4; dy++ {
			for dx := -4; dx <= 4; dx++ {
				dist := maxInt(absInt(dx), absInt(dy))
				dark := dist != 2 && dist != 4
				setFunc(cx+dx, cy+dy, dark)
			}
		}
	}
	drawFinder(3, 3)
	drawFinder(n-4, 3)
	drawFinder(3, n-4)

	// Alignment patterns (skip the 3 corners occupied by finder patterns)
	coords := spec.alignCoords
	for i, cy := range coords {
		for j, cx := range coords {
			if (i == 0 && j == 0) || (i == 0 && j == len(coords)-1) || (i == len(coords)-1 && j == 0) {
				continue
			}
			for dy := -2; dy <= 2; dy++ {
				for dx := -2; dx <= 2; dx++ {
					dist := maxInt(absInt(dx), absInt(dy))
					setFunc(cx+dx, cy+dy, dist != 1)
				}
			}
		}
	}

	// Reserve format info areas and fixed dark module
	for i := 0; i <= 8; i++ {
		if i != 6 {
			setFunc(8, i, false)
			setFunc(i, 8, false)
		}
	}
	for i := 0; i < 8; i++ {
		setFunc(n-1-i, 8, false)
	}
	for i := 0; i < 7; i++ {
		setFunc(8, n-1-i, false)
	}
	setFunc(8, n-8, true)

	// Reserve version info areas for Versions 7+
	if spec.version >= 7 {
		for i := 0; i < 18; i++ {
			a := n - 11 + i%3
			b := i / 3
			setFunc(a, b, false)
			setFunc(b, a, false)
		}
	}
}

func drawDataBits(mod, isFunc [][]bool, codewords []byte) {
	n := len(mod)
	bitIdx := 0
	totalBits := len(codewords) * 8

	upward := true
	for right := n - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5 // Skip vertical timing column
		}
		for step := 0; step < n; step++ {
			y := step
			if upward {
				y = n - 1 - step
			}
			for j := 0; j < 2; j++ {
				x := right - j
				if !isFunc[y][x] {
					dark := false
					if bitIdx < totalBits {
						dark = ((codewords[bitIdx>>3] >> uint(7-(bitIdx&7))) & 1) != 0
					}
					mod[y][x] = dark
					bitIdx++
				}
			}
		}
		upward = !upward
	}
}

func applyMask(grid, isFunc [][]bool, mask int) {
	n := len(grid)
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if isFunc[y][x] {
				continue
			}
			var invert bool
			switch mask {
			case 0:
				invert = (x+y)%2 == 0
			case 1:
				invert = y%2 == 0
			case 2:
				invert = x%3 == 0
			case 3:
				invert = (x+y)%3 == 0
			case 4:
				invert = (y/2+x/3)%2 == 0
			case 5:
				invert = (x*y)%2+(x*y)%3 == 0
			case 6:
				invert = ((x*y)%2+(x*y)%3)%2 == 0
			case 7:
				invert = ((x+y)%2+(x*y)%3)%2 == 0
			}
			if invert {
				grid[y][x] = !grid[y][x]
			}
		}
	}
}

// qrFormatBitsLevelL computes the 15-bit format info for EC Level L (01) and mask (0..7).
func qrFormatBitsLevelL(mask int) int {
	data := (0b01 << 3) | (mask & 0b111)
	rem := data
	for i := 0; i < 10; i++ {
		rem = (rem << 1) ^ ((rem >> 9) * 0x537)
	}
	return ((data << 10) | rem) ^ 0x5412
}

// qrVersionBits computes the 18-bit version info for Versions 7..40 (BCH(18,6) with 0x1F25).
func qrVersionBits(version int) int {
	rem := version
	for i := 0; i < 12; i++ {
		rem = (rem << 1) ^ ((rem >> 11) * 0x1F25)
	}
	return (version << 12) | rem
}

func drawVersionBits(grid [][]bool, version int) {
	n := len(grid)
	bits := qrVersionBits(version)
	for i := 0; i < 18; i++ {
		dark := ((bits >> uint(i)) & 1) != 0
		a := n - 11 + i%3
		b := i / 3
		grid[b][a] = dark
		grid[a][b] = dark
	}
}

func drawFormatBits(grid [][]bool, mask int) {
	n := len(grid)
	bits := qrFormatBitsLevelL(mask)
	bitAt := func(i int) bool {
		return ((bits >> uint(i)) & 1) != 0
	}

	// Copy 1: around top-left finder
	for i := 0; i <= 5; i++ {
		grid[i][8] = bitAt(i)
	}
	grid[7][8] = bitAt(6)
	grid[8][8] = bitAt(7)
	grid[8][7] = bitAt(8)
	for i := 9; i < 15; i++ {
		grid[8][14-i] = bitAt(i)
	}

	// Copy 2: top-right and bottom-left
	for i := 0; i < 8; i++ {
		grid[8][n-1-i] = bitAt(i)
	}
	for i := 8; i < 15; i++ {
		grid[n-15+i][8] = bitAt(i)
	}
}

func evaluatePenalty(grid [][]bool) int {
	n := len(grid)
	penalty := 0

	for y := 0; y < n; y++ {
		runColor := grid[y][0]
		runLen := 1
		for x := 1; x < n; x++ {
			if grid[y][x] == runColor {
				runLen++
				if runLen == 5 {
					penalty += 3
				} else if runLen > 5 {
					penalty++
				}
			} else {
				runColor = grid[y][x]
				runLen = 1
			}
		}
	}
	for x := 0; x < n; x++ {
		runColor := grid[0][x]
		runLen := 1
		for y := 1; y < n; y++ {
			if grid[y][x] == runColor {
				runLen++
				if runLen == 5 {
					penalty += 3
				} else if runLen > 5 {
					penalty++
				}
			} else {
				runColor = grid[y][x]
				runLen = 1
			}
		}
	}

	for y := 0; y < n-1; y++ {
		for x := 0; x < n-1; x++ {
			c := grid[y][x]
			if grid[y][x+1] == c && grid[y+1][x] == c && grid[y+1][x+1] == c {
				penalty += 3
			}
		}
	}

	dark := 0
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if grid[y][x] {
				dark++
			}
		}
	}
	total := n * n
	k := absInt(dark*20-total*10) / total
	penalty += k * 10

	return penalty
}

func cloneGrid(src [][]bool) [][]bool {
	out := make([][]bool, len(src))
	for i := range src {
		out[i] = make([]bool, len(src[i]))
		copy(out[i], src[i])
	}
	return out
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
