package service

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

type copyCounts struct {
	notes      int
	otherFiles int
	subfolders int
}

func stageFolderCopy(root string, cf *copyFolderPlan, stageDir string) error {
	var counts copyCounts
	if err := copyFolderTree(cf.source.full, stageDir, cf.source.rel, "", cf.byOld, &counts); err != nil {
		return err
	}
	scan := cf.source.scan
	if counts.notes != scan.notes || counts.otherFiles != scan.otherFiles || counts.subfolders != scan.subfolders {
		return errExternallyChanged
	}
	after, err := scanFolder(cf.source.full, cf.source.rel)
	if err != nil {
		return folderScanError(cf.source.rel, err)
	}
	if after.fingerprint != scan.fingerprint {
		return errExternallyChanged
	}
	return nil
}

func copyFolderTree(srcDir, dstDir, folderRel, subPrefix string, inner map[string]*copyInnerNote, counts *copyCounts) error {
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return errExternallyChanged
		}
		return readError(err)
	}
	for _, entry := range entries {
		name := entry.Name()
		childSub := name
		if subPrefix != "" {
			childSub = subPrefix + "/" + name
		}
		rel := path.Join(folderRel, childSub)
		srcPath := filepath.Join(srcDir, name)
		info, err := os.Lstat(srcPath)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return errExternallyChanged
			}
			return readError(err)
		}
		if _, linked, lerr := linkTargetOf(srcPath, info); lerr != nil || linked || info.Mode()&fs.ModeSymlink != 0 {
			return errUnsafeItem
		}
		dstPath := filepath.Join(dstDir, name)
		if info.IsDir() {
			counts.subfolders++
			if err := os.Mkdir(dstPath, 0o755); err != nil {
				return writeError(err)
			}
			if err := copyFolderTree(srcPath, dstPath, folderRel, childSub, inner, counts); err != nil {
				return err
			}
			continue
		}
		if !info.Mode().IsRegular() {
			return errUnsafeItem
		}
		snap, err := snapshotFile(srcPath)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) || errors.Is(err, errExternallyChanged) {
				return errExternallyChanged
			}
			return errUnsafeItem
		}
		if strings.EqualFold(path.Ext(name), ".md") {
			np, ok := inner[cleanRelSlash(rel)]
			if !ok || len(np.out) == 0 {
				return errExternallyChanged
			}
			if err := writeStagedFile(dstPath, np.out); err != nil {
				return err
			}
			st, err := os.Stat(dstPath)
			if err != nil {
				return writeError(err)
			}
			np.mtime = st.ModTime().UnixMilli()
			counts.notes++
		} else {
			if err := writeStagedFile(dstPath, snap.data); err != nil {
				return err
			}
			counts.otherFiles++
		}
	}
	return nil
}

func writeStagedFile(path string, data []byte) error {
	if err := os.WriteFile(path, data, 0o666); err != nil {
		return writeError(err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Size() != int64(len(data)) {
		if err != nil {
			return writeError(err)
		}
		return writeError(errors.New("staged file size mismatch"))
	}
	return nil
}
