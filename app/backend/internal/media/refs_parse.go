package media

import (
	"slices"
	"strings"
)

type span struct {
	start, end int
}

func imageURLs(body string) []imageURL {
	ranges := codeRanges(body)
	found := []imageURL{}
	for i := 0; i < len(body); {
		if inCodeRange(ranges, i) {
			i++
			continue
		}
		if strings.HasPrefix(body[i:], "<!--") {
			end := strings.Index(body[i+4:], "-->")
			if end < 0 {
				i = len(body)
			} else {
				i = i + 4 + end + 3
			}
			continue
		}
		if body[i] == '!' && i+1 < len(body) && body[i+1] == '[' {
			if img, ok := markdownImageAt(body, i); ok {
				found = append(found, img.url)
				i = img.end
				continue
			}
			i++
			continue
		}
		if body[i] == '<' && i+4 <= len(body) && strings.EqualFold(body[i:i+4], "<img") && imgTagBoundary(body, i+4) {
			if img, ok := htmlImageAt(body, i); ok {
				found = append(found, img.url)
				i = img.end
				continue
			}
		}
		i++
	}
	return found
}

func inCodeRange(ranges []span, index int) bool {
	for _, r := range ranges {
		if index < r.start {
			return false
		}
		if index < r.end {
			return true
		}
	}
	return false
}

func fencedRanges(body string) []span {
	ranges := []span{}
	openChar := byte(0)
	openLen, openStart := 0, 0
	isOpen := false
	lineStart := 0
	for i := 0; i <= len(body); i++ {
		if i < len(body) && body[i] != '\n' {
			continue
		}
		line := body[lineStart:i]
		if ch, n, rest, ok := fenceLine(line); ok {
			if !isOpen {
				isOpen, openChar, openLen, openStart = true, ch, n, lineStart
			} else if ch == openChar && n >= openLen && strings.TrimSpace(rest) == "" {
				end := min(i+1, len(body))
				ranges = append(ranges, span{openStart, end})
				isOpen = false
			}
		}
		lineStart = i + 1
	}
	if isOpen {
		ranges = append(ranges, span{openStart, len(body)})
	}
	return ranges
}

func fenceLine(line string) (ch byte, length int, rest string, ok bool) {
	i := 0
	for i < len(line) && i < 3 && line[i] == ' ' {
		i++
	}
	if i >= len(line) || (line[i] != '`' && line[i] != '~') {
		return 0, 0, "", false
	}
	ch = line[i]
	j := i
	for j < len(line) && line[j] == ch {
		j++
	}
	if j-i < 3 {
		return 0, 0, "", false
	}
	return ch, j - i, line[j:], true
}

func inlineCodeRanges(body string, fenced []span) []span {
	ranges := []span{}
	for i := 0; i < len(body); {
		skipped := false
		for _, r := range fenced {
			if i >= r.start && i < r.end {
				i = r.end
				skipped = true
				break
			}
		}
		if skipped {
			continue
		}
		if body[i] != '`' {
			i++
			continue
		}
		length := 1
		for i+length < len(body) && body[i+length] == '`' {
			length++
		}
		j := i + length
		closeAt := -1
		for j < len(body) {
			if body[j] == '\n' {
				k := j + 1
				for k < len(body) && (body[k] == ' ' || body[k] == '\t' || body[k] == '\r') {
					k++
				}
				if k >= len(body) || body[k] == '\n' {
					break
				}
			}
			if body[j] == '`' {
				run := 1
				for j+run < len(body) && body[j+run] == '`' {
					run++
				}
				if run == length {
					closeAt = j
					break
				}
				j += run
				continue
			}
			j++
		}
		if closeAt < 0 {
			i += length
			continue
		}
		ranges = append(ranges, span{i, closeAt + length})
		i = closeAt + length
	}
	return ranges
}

func codeRanges(body string) []span {
	fenced := fencedRanges(body)
	all := append(append([]span{}, fenced...), inlineCodeRanges(body, fenced)...)
	slices.SortFunc(all, func(a, b span) int { return a.start - b.start })
	return all
}

func isSpaceByte(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v'
}

func skipSpace(body string, index int) int {
	i := index
	for i < len(body) && isSpaceByte(body[i]) {
		i++
	}
	return i
}

type imageMatch struct {
	url imageURL
	end int
}

func markdownImageAt(body string, bang int) (imageMatch, bool) {
	close := bang + 2
	depth := 1
	for close < len(body) {
		ch := body[close]
		if ch == '\\' && close+1 < len(body) {
			close += 2
			continue
		}
		if ch == '[' {
			depth++
		} else if ch == ']' {
			depth--
			if depth == 0 {
				break
			}
		}
		close++
	}
	if close >= len(body) || body[close] != ']' {
		return imageMatch{}, false
	}
	open := skipSpace(body, close+1)
	if open >= len(body) || body[open] != '(' {
		return imageMatch{}, false
	}

	var start, end int
	i := skipSpace(body, open+1)
	if i >= len(body) {
		return imageMatch{}, false
	}
	if body[i] == '<' {
		start = i + 1
		j := start
		for j < len(body) && body[j] != '>' {
			if body[j] == '\n' {
				return imageMatch{}, false
			}
			if body[j] == '\\' && j+1 < len(body) {
				j += 2
			} else {
				j++
			}
		}
		if j >= len(body) {
			return imageMatch{}, false
		}
		end = j
		i = j + 1
	} else {
		start = i
		parens := 0
		j := i
		for ; j < len(body); j++ {
			ch := body[j]
			if ch == '\\' && j+1 < len(body) {
				j++
				continue
			}
			if ch == '\n' {
				break
			}
			if ch == '(' {
				parens++
				continue
			}
			if ch == ')' {
				if parens == 0 {
					break
				}
				parens--
				continue
			}
			if ch == ' ' || ch == '\t' {
				break
			}
		}
		end = j
		i = j
	}
	if end == start {
		return imageMatch{}, false
	}

	i = skipSpace(body, i)
	if i < len(body) && (body[i] == '"' || body[i] == '\'' || body[i] == '(') {
		closer := byte(')')
		if body[i] != '(' {
			closer = body[i]
		}
		j := i + 1
		for j < len(body) && body[j] != closer {
			if body[j] == '\\' && j+1 < len(body) {
				j += 2
			} else {
				j++
			}
		}
		if j >= len(body) {
			return imageMatch{}, false
		}
		i = skipSpace(body, j+1)
	}
	if i >= len(body) || body[i] != ')' {
		return imageMatch{}, false
	}
	return imageMatch{url: imageURL{url: body[start:end], start: start, end: end}, end: i + 1}, true
}

func htmlImageAt(body string, open int) (imageMatch, bool) {
	i := open + 4
	srcStart, srcEnd := -1, -1
	hasSrc := false
	for i < len(body) {
		for i < len(body) && isSpaceByte(body[i]) {
			i++
		}
		if i >= len(body) {
			return imageMatch{}, false
		}
		if body[i] == '>' {
			if !hasSrc {
				return imageMatch{}, false
			}
			return imageMatch{url: imageURL{url: body[srcStart:srcEnd], start: srcStart, end: srcEnd}, end: i + 1}, true
		}
		if body[i] == '/' && i+1 < len(body) && body[i+1] == '>' {
			if !hasSrc {
				return imageMatch{}, false
			}
			return imageMatch{url: imageURL{url: body[srcStart:srcEnd], start: srcStart, end: srcEnd}, end: i + 2}, true
		}
		nameStart := i
		for i < len(body) && !isSpaceByte(body[i]) && body[i] != '=' && body[i] != '/' && body[i] != '>' {
			i++
		}
		name := strings.ToLower(body[nameStart:i])
		if name == "" {
			i++
			continue
		}
		for i < len(body) && isSpaceByte(body[i]) {
			i++
		}
		valueStart, valueEnd := -1, -1
		hasValue := false
		if i < len(body) && body[i] == '=' {
			i++
			for i < len(body) && isSpaceByte(body[i]) {
				i++
			}
			if i >= len(body) {
				return imageMatch{}, false
			}
			quote := body[i]
			if quote == '"' || quote == '\'' {
				start := i + 1
				j := start
				for j < len(body) && body[j] != quote {
					j++
				}
				if j >= len(body) {
					return imageMatch{}, false
				}
				valueStart, valueEnd = start, j
				i = j + 1
			} else {
				start := i
				for i < len(body) && !isSpaceByte(body[i]) && body[i] != '>' {
					i++
				}
				valueStart, valueEnd = start, i
			}
			hasValue = true
		}
		if name == "src" && hasValue && !hasSrc {
			srcStart, srcEnd, hasSrc = valueStart, valueEnd, true
		}
	}
	return imageMatch{}, false
}

func imgTagBoundary(body string, index int) bool {
	if index >= len(body) {
		return true
	}
	ch := body[index]
	return ch == '/' || ch == '>' || isSpaceByte(ch)
}
