package service

import (
	"tangzhi/internal/media"
	"tangzhi/internal/note"
	"tangzhi/internal/tags"
)

// CreateInInput 是 CreateIn 的入参：目标目录（库根相对路径，空串或 "." 表示库根）与新建笔记的字段。
// 校验与 Create 相同，只要求 Gen；Dir 必须存在且不是应用内部目录。
type CreateInInput struct {
	Dir   string      `json:"dir"`
	Title *string     `json:"title,omitempty"`
	Tags  *[]string   `json:"tags,omitempty"`
	Cover *CoverInput `json:"cover,omitempty"`
	Body  *string     `json:"body,omitempty"`
	Gen   uint64      `json:"gen"`
}

// CreateIn 在指定目录新建笔记：校验、重名规则与 writeNew 流程同 Create，不改 Create 的入参和语义。
func (s *Service) CreateIn(in CreateInInput) Result {
	return wrap("CreateIn", func() (any, error) { return s.createIn(in) })
}

func (s *Service) createIn(in CreateInInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("CreateIn:captured")
	if in.Title == nil {
		return nil, note.ErrTitleEmpty
	}
	stem, err := note.CleanTitle(*in.Title)
	if err != nil {
		return nil, err
	}
	cleaned := []string{}
	if in.Tags != nil {
		cleaned, err = tags.Clean(*in.Tags)
		if err != nil {
			return nil, err
		}
	}
	coverSrc, err := coverBytes(in.Cover)
	if err != nil {
		return nil, err
	}
	body := ""
	if in.Body != nil {
		body = *in.Body
	}

	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}
	dir, _, err := resolveDir(root, in.Dir)
	if err != nil {
		return nil, err
	}
	id, err := s.freshID()
	if err != nil {
		return nil, err
	}
	at := s.now()
	n := note.Note{Meta: note.Meta{ID: id, Tags: cleaned, Created: at, Updated: at}, Body: body}
	var cover *media.File
	if coverSrc != nil {
		f, err := media.Prepare(media.Cover, id, coverSrc, at)
		if err != nil {
			return nil, err
		}
		cover = &f
	}
	return s.writeNew(root, dir, stem, "CreatedIn", n, cover, nil)
}
