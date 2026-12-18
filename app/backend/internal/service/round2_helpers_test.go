package service

import "tangzhi/internal/note"

// genOf 读当前库代际，用于在测试里构造请求携带的目标证据。
func genOf(s *Service) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rootGen
}

func refOf(s *Service, n note.Note) NoteRefInput {
	return NoteRefInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s)}
}

func saveOf(s *Service, n note.Note, body string) SaveInput {
	return SaveInput{ID: n.ID, Path: n.Path, Body: body, BaseMTime: n.MTime, Gen: genOf(s)}
}

func imageOf(s *Service, n note.Note, data string) ImageInput {
	return ImageInput{ID: n.ID, Data: data, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s)}
}

func withGen(s *Service, in MetaInput) MetaInput {
	if in.Gen == 0 {
		in.Gen = genOf(s)
	}
	return in
}
