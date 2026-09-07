package store

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestJournalExportLockCancellation(t *testing.T) {
	s := &Store{}
	lock := s.journalLock(1)
	lock.lifecycle.Lock()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	release, err := s.LockJournalExportContext(ctx, 1)
	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.Nil(t, release)
	lock.lifecycle.Unlock()
	release, err = s.LockJournalExportContext(context.Background(), 1)
	require.NoError(t, err)
	release()
}
