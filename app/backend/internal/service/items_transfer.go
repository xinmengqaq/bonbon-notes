package service

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
)

// moveDir 与 placeNewDir、removeTree 是目录改名/发布/清理入口；目录落位统一走无覆盖的 PlaceNew，
// 测试替换它们注入失败，正常构建直接调用系统能力。
var (
	moveDir     = atomic.PlaceNew
	placeNewDir = atomic.PlaceNew
	removeTree  = os.RemoveAll
)

// ItemTarget 是移动/复制/预检的一个对象：笔记带 id、路径与发起时的版本证据；
// 文件夹 kind="folder"，带库根相对路径与内容指纹证据（移动时必填，复制可省略）。
type ItemTarget struct {
	Kind        string `json:"kind,omitempty"`
	ID          string `json:"id,omitempty"`
	Path        string `json:"path"`
	BaseMTime   int64  `json:"baseMtime,omitzero"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// PrecheckItemsInput 是 PrecheckItems 的入参：操作类型 "move"/"copy"、目标目录（空串或 "." 为库根）、
// 来源对象与发起时的库代际。
type PrecheckItemsInput struct {
	Gen   uint64       `json:"gen"`
	Op    string       `json:"op"`
	Dest  string       `json:"dest"`
	Items []ItemTarget `json:"items"`
}

// PrecheckItem 是预检后的一个归并顶层对象：目标路径（移动为预计落位，复制为自动编号后的落位）、
// 是否无需移动/重名冲突、文件夹递归数量/内容指纹与夹内无法安全重定位的笔记相对路径。
type PrecheckItem struct {
	Kind        string   `json:"kind"`
	ID          string   `json:"id,omitempty"`
	Path        string   `json:"path"`
	Target      string   `json:"target"`
	NoOp        bool     `json:"noop,omitempty"`
	Conflict    bool     `json:"conflict,omitempty"`
	Notes       int      `json:"notes"`
	OtherFiles  int      `json:"otherFiles,omitempty"`
	Subfolders  int      `json:"subfolders,omitempty"`
	Fingerprint string   `json:"fingerprint,omitempty"`
	Unresolved  []string `json:"unresolved,omitempty"`
}

// PrecheckItemsData 是 PrecheckItems 的返回数据：归并后的对象、重名冲突的目标相对路径与
// 引用了要移动/重命名目录内资源的外部笔记相对路径。
type PrecheckItemsData struct {
	Items        []PrecheckItem `json:"items"`
	Conflicts    []string       `json:"conflicts,omitempty"`
	ReferencedBy []string       `json:"referencedBy,omitempty"`
}

// PrecheckItems 只读预检移动或复制：不写盘，列出重名冲突、无需移动、夹内/外部引用问题与归并后的数量。
func (s *Service) PrecheckItems(in PrecheckItemsInput) Result {
	return wrap("PrecheckItems", func() (any, error) { return s.precheckItems(in) })
}

type transferInputs struct {
	root     string
	destRel  string // 空串表示库根
	destFull string
	folders  []*folderSource
	notes    []*noteSource
}

type folderSource struct {
	rel  string
	full string
	scan folderScan
}

type noteSource struct {
	id     string
	rel    string
	loaded loadedNote
}

// prepareTransfer 在持有 saveMu 时校验代际、目标目录、目标形状，归并父子与重复证据并读取全部来源。
// 文件夹先扫完并按调用方要求核验/要求指纹，只留最上层；夹内笔记随文件夹处理，不再单独核验或返回。
func (s *Service) prepareTransfer(tok rootToken, gen uint64, dest string, items []ItemTarget, requireFolderFingerprint bool) (*transferInputs, error) {
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if gen == 0 || gen != tok.gen {
		return nil, errStaleRoot
	}
	destRel, destFull, err := resolveDir(root, dest)
	if err != nil {
		return nil, err
	}
	destRel = cleanRelSlash(destRel)

	seenNotes := make(map[string]int64, len(items))
	var rawFolders, rawNotes []ItemTarget
	for _, it := range items {
		switch it.Kind {
		case "", "note":
			if it.ID == "" || it.Path == "" || it.BaseMTime <= 0 || it.Fingerprint != "" {
				return nil, errNoteNotFound
			}
			key := it.ID + "\x00" + it.Path
			if prev, ok := seenNotes[key]; ok {
				if prev != it.BaseMTime {
					return nil, errNoteNotFound
				}
				continue
			}
			seenNotes[key] = it.BaseMTime
			rawNotes = append(rawNotes, it)
		case "folder":
			if it.Path == "" || it.ID != "" || it.BaseMTime != 0 ||
				(requireFolderFingerprint && it.Fingerprint == "") {
				return nil, errNoteNotFound
			}
			rawFolders = append(rawFolders, it)
		default:
			return nil, errNoteNotFound
		}
	}

	seenFolders := make(map[string]string, len(rawFolders))
	var resolved []*folderSource
	for _, it := range rawFolders {
		rel, full, err := resolveFolderNoLink(root, it.Path)
		if err != nil {
			return nil, folderPathError(it.Path, err)
		}
		if prev, ok := seenFolders[rel]; ok {
			if prev != it.Fingerprint {
				return nil, errNoteNotFound
			}
			continue
		}
		seenFolders[rel] = it.Fingerprint
		scan, err := scanFolder(full, rel)
		if err != nil {
			return nil, folderScanError(rel, err)
		}
		if it.Fingerprint != "" && scan.fingerprint != it.Fingerprint {
			return nil, withDetail(errExternallyChanged, rel)
		}
		resolved = append(resolved, &folderSource{rel: rel, full: full, scan: scan})
	}
	var topFolders []*folderSource
	for i := range resolved {
		nested := false
		for j := range resolved {
			if i != j && pathWithinFolder(resolved[i].rel, resolved[j].rel) {
				nested = true
				break
			}
		}
		if !nested {
			topFolders = append(topFolders, resolved[i])
		}
	}
	for _, f := range topFolders {
		// 目标目录位于要移动/复制的文件夹内会形成循环或把新对象放进自己内部。
		if destRel == f.rel || pathWithinFolder(destRel, f.rel) {
			return nil, withDetail(errNoteNotFound, f.rel)
		}
	}

	var notes []*noteSource
	for _, it := range rawNotes {
		inside := false
		for _, f := range topFolders {
			if pathWithinFolder(it.Path, f.rel) {
				inside = true
				break
			}
		}
		if inside {
			continue
		}
		_, rel, err := s.resolveNoteTarget(tok, gen, it.ID, it.Path)
		if err != nil {
			return nil, err
		}
		if err := requireBaseMTime(it.BaseMTime); err != nil {
			return nil, err
		}
		loaded, err := loadNote(root, rel, it.ID)
		if err != nil {
			return nil, err
		}
		if loaded.info.ModTime().UnixMilli() != it.BaseMTime {
			return nil, errExternallyChanged
		}
		notes = append(notes, &noteSource{id: it.ID, rel: rel, loaded: loaded})
	}
	return &transferInputs{root: root, destRel: destRel, destFull: destFull, folders: topFolders, notes: notes}, nil
}

func (s *Service) precheckItems(in PrecheckItemsInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("PrecheckItems:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	switch in.Op {
	case "move":
		inputs, err := s.prepareTransfer(tok, in.Gen, in.Dest, in.Items, false)
		if err != nil {
			return nil, err
		}
		plan, err := s.planMove(inputs)
		if err != nil {
			return nil, err
		}
		return plan.precheck(), nil
	case "copy":
		inputs, err := s.prepareTransfer(tok, in.Gen, in.Dest, in.Items, false)
		if err != nil {
			return nil, err
		}
		plan, err := s.planCopy(inputs, true)
		if err != nil {
			return nil, err
		}
		return plan.precheck(), nil
	default:
		return nil, errNoteNotFound
	}
}

type pathPair struct {
	from string
	to   string
}

func referenceBlockedError(groups ...[]string) error {
	var all []string
	seen := map[string]bool{}
	for _, group := range groups {
		for _, rel := range group {
			if rel != "" && !seen[rel] {
				seen[rel] = true
				all = append(all, rel)
			}
		}
	}
	return withDetail(media.ErrReferenceUnsafe, strings.Join(all, "\n"))
}

func (s *Service) recordMovedNote(root, id, oldRel, newRel string, n note.Note, size int) {
	// 夹内可能有尚未进索引的外部新增笔记：replacePath 未命中旧路径时由 addPath 补登记，后续保存才能按新路径定位。
	s.replacePath(root, id, oldRel, newRel)
	s.addPath(root, id, newRel)
	s.forgetOwn(root, oldRel)
	s.rememberOwn(root, newRel, n, size)
}

func (s *Service) indexedIDs(root string) map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return nil
	}
	out := make(map[string]string)
	for id, paths := range s.paths {
		for _, rel := range paths {
			out[rel] = id
		}
	}
	return out
}

// loadNoteAt 读取文件夹内的一篇笔记并解析；不存在/读取失败/外部变化分别保留原错误语义。
func loadNoteAt(root, rel string) (loadedNote, error) {
	full := filepath.Join(root, filepath.FromSlash(rel))
	snap, err := snapshotFile(full)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return loadedNote{}, errExternallyChanged
		}
		if errors.Is(err, errExternallyChanged) {
			return loadedNote{}, err
		}
		return loadedNote{}, readError(err)
	}
	n := note.Parse(rel, snap.data, snap.info.ModTime())
	return loadedNote{note: n, data: snap.data, info: snap.info, sum: snap.sum}, nil
}

// externalNotesReferencing 扫描库内不在移动/重命名集合中的笔记，列出引用了这些目录内资源的外部轨引用方。
// 读取失败/并发变化不当作没有引用；已消失的路径跳过。
func (s *Service) externalNotesReferencing(root string, folders []string, skip map[string]bool) ([]string, error) {
	rels, err := library.Scan(root)
	if err != nil {
		return nil, readError(err)
	}
	var out []string
	for _, rel := range rels {
		if cleanRelSlash(rel) == "" || skip[cleanRelSlash(rel)] {
			continue
		}
		inside := false
		for _, folder := range folders {
			if pathWithinFolder(rel, folder) {
				inside = true
				break
			}
		}
		if inside {
			continue
		}
		full := filepath.Join(root, filepath.FromSlash(rel))
		snap, err := snapshotFile(full)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if errors.Is(err, errExternallyChanged) {
				return nil, errExternallyChanged
			}
			return nil, readError(err)
		}
		n := note.Parse(rel, snap.data, snap.info.ModTime())
		if media.RefsInto(n.Body, rel, folders) {
			out = append(out, rel)
		}
	}
	slices.Sort(out)
	return out, nil
}

func sameRelPath(a, b string) bool {
	ca, cb := cleanRelSlash(a), cleanRelSlash(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// pathPrefixRest 按目录段判断 child 是否是 folder 的后代并返回剩余相对路径；段比较复用 pathWithinFolder。
func pathPrefixRest(child, folder string) (string, bool) {
	if !pathWithinFolder(child, folder) {
		return "", false
	}
	return relRest(child, folder), true
}

// relRest 返回 canonical 子路径相对 folder 的剩余段；调用方保证 child 在 folder 内。
func relRest(child, folder string) string {
	c := strings.Split(cleanRelSlash(child), "/")
	f := strings.Split(cleanRelSlash(folder), "/")
	if f[0] == "" || len(c) <= len(f) {
		return path.Base(child)
	}
	return strings.Join(c[len(f):], "/")
}

// rescanFolder 在规划后重新核对源目录；目录消失/被替换/内容变化按 2004 目录路径拒绝。
func rescanFolder(full, rel string) (folderScan, error) {
	after, err := scanFolder(full, rel)
	if err != nil {
		if errors.Is(err, errNoteNotFound) || errors.Is(err, errExternallyChanged) {
			return folderScan{}, withDetail(errExternallyChanged, rel)
		}
		return folderScan{}, folderScanError(rel, err)
	}
	return after, nil
}

// verifyFolderUnchanged 在真正改名/移动目录前重扫，证明内容指纹仍是规划时那一份。
func verifyFolderUnchanged(full, rel, expected string) error {
	after, err := rescanFolder(full, rel)
	if err != nil {
		return err
	}
	if after.fingerprint != expected {
		return withDetail(errExternallyChanged, rel)
	}
	return nil
}

// sameFolderExcept 判断重扫后的目录是否只改动了 allowed 中本次自己写入的条目（目录身份与其余条目不变）。
func sameFolderExcept(before, after folderScan, allowed map[string]bool) bool {
	if before.identity != after.identity {
		return false
	}
	for path := range allowed {
		if _, ok := after.entries[path]; !ok {
			return false
		}
	}
	for path, line := range before.entries {
		if allowed[path] {
			continue
		}
		if after.entries[path] != line {
			return false
		}
	}
	for path := range after.entries {
		if allowed[path] {
			continue
		}
		if _, ok := before.entries[path]; !ok {
			return false
		}
	}
	return true
}
