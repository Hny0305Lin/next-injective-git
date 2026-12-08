package suitev5

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/Hny0305Lin/next-injective-git/cli/internal/gitio"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/i18n"
)

func Command(ctx context.Context, args []string, out io.Writer) error {
	usage := func() error {
		return i18n.Errorf("usage: igit v5 key | register | serve [bundle] | web | create <name> <branch> | publish <repo-id> | invite/revoke <repo-id> <wallet>",
			"用法：igit v5 key | register | serve [前端包] | web | create <名称> <分支> | publish <仓库 ID> | invite/revoke <仓库 ID> <钱包>")
	}
	if len(args) == 0 {
		return usage()
	}
	s, err := Load("")
	if err != nil {
		return err
	}
	switch args[0] {
	case "key":
		if len(args) != 1 {
			return usage()
		}
		path, err := s.newIdentity()
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, path)
		return err
	case "register":
		if len(args) != 1 {
			return usage()
		}
		return s.register(ctx)
	case "serve":
		if len(args) > 2 {
			return usage()
		}
		var bundle []byte
		if len(args) == 2 {
			bundle, err = os.ReadFile(args[1])
			if err != nil {
				return err
			}
		}
		return s.Serve(ctx, bundle)
	case "web":
		if len(args) != 1 || s.WebOrigin == "" {
			return usage()
		}
		return writeWebPage(out, s.Profile)
	case "create":
		if len(args) != 3 {
			return usage()
		}
		id, err := s.create(ctx, args[1], args[2])
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, id)
		return err
	case "publish":
		if len(args) != 2 {
			return usage()
		}
		tip, err := s.publish(ctx, args[1])
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, tip)
		return err
	case "invite", "revoke":
		if len(args) != 3 {
			return usage()
		}
		return s.setMember(ctx, args[1], strings.ToLower(args[2]), args[0] == "invite")
	default:
		return usage()
	}
}

// Remote accepts the normal Git helper protocol for explicitly qualified v5 URLs.
func Remote(ctx context.Context, raw string, in io.Reader, out io.Writer) (handled bool, err error) {
	path := raw
	for _, prefix := range []string{"igit://", "igit::"} {
		if strings.HasPrefix(path, prefix) {
			path = strings.TrimPrefix(path, prefix)
			break
		}
	}
	if !strings.HasPrefix(path, "0x") {
		return false, nil
	}
	directory, repoID, ok := strings.Cut(path, "/")
	if !ok || !addressPattern.MatchString(directory) || !repoPattern.MatchString(repoID) {
		return true, i18n.Errorf("expected igit://<v5-directory>/<repository-id>", "需要 igit://<v5 Directory>/<仓库 ID>")
	}
	s, err := Load(directory)
	if err != nil {
		return true, err
	}
	scanner := bufio.NewScanner(in)
	var current snapshot
	listed := false
	for scanner.Scan() {
		line := scanner.Text()
		switch {
		case line == "":
			return true, nil
		case line == "capabilities":
			fmt.Fprint(out, "fetch\noption\n\n")
		case strings.HasPrefix(line, "option "):
			fmt.Fprintln(out, "unsupported")
		case line == "list" || line == "list for-push":
			current, err = s.repository(ctx, repoID)
			if err != nil {
				return true, err
			}
			listed = true
			if current.Revision != 0 {
				fmt.Fprintf(out, "@%s HEAD\n%s %s\n", current.Ref, current.Commit, current.Ref)
			}
			fmt.Fprintln(out)
		case strings.HasPrefix(line, "fetch "):
			for {
				if !listed || current.Revision == 0 || (line != "fetch "+current.Commit+" "+current.Ref && line != "fetch "+current.Commit+" HEAD") {
					return true, i18n.Errorf("fetch request does not match the verified Suite v5 ref", "fetch 请求与已验证的 Suite v5 ref 不符")
				}
				if !scanner.Scan() {
					if err := scanner.Err(); err != nil {
						return true, err
					}
					return true, io.ErrUnexpectedEOF
				}
				line = scanner.Text()
				if line == "" {
					break
				}
			}
			repo, err := gitio.FromEnv()
			if err != nil {
				return true, err
			}
			if err = s.fetch(ctx, repoID, current, repo); err != nil {
				return true, err
			}
			fmt.Fprintln(out)
		default:
			return true, i18n.Errorf("Suite v5 remote supports read-only Git operations", "Suite v5 远程仅支持只读 Git 操作")
		}
	}
	return true, scanner.Err()
}
