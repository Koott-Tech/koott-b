/**
 * 18 Dec design update, Concerns filter (F1): utils/concernMatcher reads the free text the Wix
 * import left in area_of_expertise, and utils/expertise maps what it names onto the Concerns list.
 * The phrases are real ones from the local and demo data. Pure functions, no database.
 */
const { matchPhrase, conditionsFor, normalise } = require('../utils/concernMatcher');
const { expertiseFor } = require('../utils/expertise');

describe('normalise', () => {
  test('lower case, "&" as "and", punctuation as spaces, singular words', () => {
    expect(normalise('Depression & Mood-Disorders')).toEqual(['depression', 'and', 'mood', 'disorder']);
    expect(normalise('Sleep Difficulties')).toEqual(['sleep', 'difficulty']);
    expect(normalise('LGBTQIA+ Concerns')).toEqual(['lgbtqia', 'concern']);
    expect(normalise('Stress, Loneliness, Analysis')).toEqual(['stress', 'loneliness', 'analysis']);
  });
});

describe('matchPhrase: real phrases from the data', () => {
  test.each([
    ['Anxiety and stress', ['anxiety', 'stress']],
    ['Anxiety Disorders', ['anxiety']],
    ['Anxiety, Depression and Grief', ['anxiety', 'depression', 'grief']],
    ['Anxiety (GAD, Social Anxiety)', ['anxiety', 'social-anxiety']],
    ['Anxiety, Mood And Stress Management', ['anxiety', 'depression', 'stress']],
    ['Depressive Disorders & Bipolar Disorder', ['depression', 'bipolar']],
    ['Obsessive-Compulsive Disorder (OCD)', ['ocd']],
    ['Relationship And Marital Issues', ['relationships', 'couples']],
    ['Work Stress & Burnout', ['burnout', 'stress']],
    ['Persistent sadness, loss of interest', ['depression']],
    ['Adjustment, grief and loss', ['life-transitions', 'grief']],
    ['Neurodevelopmental disorders (ADD/ADHD/ASD)', ['adhd', 'autism']],
    ['Peri & Postpartum Mental Health care', ['postpartum']],
    ['Queer-affirmative therapeutic care', ['lgbtqia']],
    ['Happiness & Well-being', ['wellbeing']],
    ['Academic Difficulties Including Learning Disability & Remedial Training', ['exam-stress']],
    ['Substance Use & Behavioural Addictions (Mobile, porn)', ['addiction']],
    ['Personality Disorders', ['personality-disorders']],
    ['Schizophrenia & Psychotic Disorders', ['schizophrenia']],
    ['Sexual Dysfunction & Sex Therapy', ['sexual-dysfunction']],
    ['Cognitive Restructuring and Unhelpful Thought Patterns', ['negative-thinking']],
  ])('%s', (phrase, expected) => {
    expect(matchPhrase(phrase)).toEqual(expected);
  });

  test('stored slugs read as words', () => {
    expect(matchPhrase('bipolar-disorder')).toEqual(['bipolar']);
    expect(matchPhrase('school-stress')).toEqual(['exam-stress']);
    expect(matchPhrase('anxiety')).toEqual(['anxiety']);
  });
});

describe('matchPhrase: no false positives', () => {
  test('a longer phrase consumes its "stress"', () => {
    expect(matchPhrase('Post-traumatic stress disorder')).toEqual(['trauma']);
    expect(matchPhrase('Trauma- and Stressor-Related Disorders')).toEqual(['trauma']);
    expect(matchPhrase('Trauma & PTSD/C-PTSD')).toEqual(['trauma']);
    expect(matchPhrase('school-stress')).not.toContain('stress');
    expect(matchPhrase('Relationship stress and dissatisfaction')).toEqual(['relationships']);
  });

  test('"loss of interest" is depression, not grief; "personality development" is not a disorder', () => {
    expect(matchPhrase('Persistent sadness, loss of interest')).not.toContain('grief');
    expect(matchPhrase('Personality Development')).toEqual(['self-esteem']);
  });

  test('"sexual orientation" is LGBTQIA+, not sexual dysfunction', () => {
    expect(matchPhrase('Sexual orientation concerns')).toEqual(['lgbtqia']);
  });

  test('whole words only', () => {
    expect(matchPhrase('Stressors at home')).toEqual([]);
    expect(matchPhrase('Address panicky clients')).toEqual([]);
  });

  test('approaches and other phrases that name no concern stay untagged', () => {
    for (const p of ['Behaviour Therapy', 'Cognitive Behavioral Therapy (CBT)', 'Psychodynamic Therapy',
      'Emotional Regulation', 'Fear of mistakes, perfectionism', 'Adolescent Issues', '', '  ']) {
      expect(matchPhrase(p)).toEqual([]);
    }
  });
});

describe('conditionsFor', () => {
  test('all phrases, each condition once; non-strings and non-arrays ignored', () => {
    expect(conditionsFor(['Anxiety Disorders', 'Stress And Anxiety', 42, null])).toEqual(['anxiety', 'stress']);
    expect(conditionsFor(null)).toEqual([]);
    expect(conditionsFor('anxiety')).toEqual([]);
  });
});

describe('expertiseFor: exact values and free text add up', () => {
  const rows = [
    { value: 'anxiety-disorders', sortOrder: 10, conditions: ['anxiety', 'social-anxiety', 'panic-attacks'] },
    { value: 'stress-management', sortOrder: 40, conditions: ['stress'] },
    { value: 'trauma', sortOrder: 220, conditions: ['trauma'] },
    { value: 'custom', sortOrder: 500, conditions: ['made-up-condition'] },
  ];

  test('free text from the Wix import maps onto the Concerns list, in sort order', () => {
    expect(expertiseFor(['Post-traumatic stress disorder', 'Anxiety & Panic'], rows)).toEqual(['anxiety-disorders', 'trauma']);
  });

  test('an exact stored condition value still counts, even one the matcher does not know', () => {
    expect(expertiseFor(['made-up-condition'], rows)).toEqual(['custom']);
    expect(expertiseFor(['stress', 'Behaviour Therapy'], rows)).toEqual(['stress-management']);
  });

  test('nothing to map', () => {
    expect(expertiseFor([], rows)).toEqual([]);
    expect(expertiseFor(['Anxiety'], [])).toEqual([]);
    expect(expertiseFor(['Anxiety'], null)).toEqual([]);
  });
});
